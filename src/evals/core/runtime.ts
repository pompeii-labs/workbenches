import type { PreparedRuntime } from '../../runtimes/contracts.js';
import { quote } from '../../runtimes/staging/shell.js';
import type { EvalDiffRuntime } from './diff.js';
import { WorkbenchError } from './error.js';
import type { EvalGradingRuntime } from './grader.js';

/** Adapts a prepared runtime without owning host storage or its lifecycle. */
export class EvalRuntime implements EvalGradingRuntime, EvalDiffRuntime {
    readonly workspaceDirectory: string;
    readonly environment: Record<string, string | undefined>;
    readonly stage?: NonNullable<EvalGradingRuntime['stage']>;
    private resultFile: Uint8Array | undefined;

    constructor(
        private readonly runtime: Pick<
            PreparedRuntime,
            'workspaceDirectory' | 'environment' | 'launch' | 'cancel' | 'stageBundle'
        > &
            Partial<Pick<PreparedRuntime, 'pathFor' | 'execute'>>,
        stage?: EvalGradingRuntime['stage']
    ) {
        this.workspaceDirectory = runtime.workspaceDirectory;
        this.environment = runtime.environment;
        const staging =
            stage ??
            (runtime.stageBundle
                ? async (bundle) => {
                      const staged = await runtime.stageBundle?.(bundle);
                      if (!staged)
                          throw new WorkbenchError(
                              'EVAL_CHECK_STAGING_UNAVAILABLE',
                              'Runtime cannot stage hidden check files'
                          );
                      return {
                          directory: staged.directory,
                          release: () => staged.cleanup(),
                      };
                  }
                : undefined);
        if (staging) this.stage = staging;
    }

    pathFor(path: string): string {
        if (!this.runtime.pathFor)
            throw new WorkbenchError(
                'EVAL_DIFF_FAILED',
                'Runtime cannot map baseline paths'
            );
        return this.runtime.pathFor(path);
    }

    execute(input: Parameters<EvalDiffRuntime['execute']>[0]) {
        if (!this.runtime.execute)
            throw new WorkbenchError(
                'EVAL_DIFF_FAILED',
                'Runtime cannot obtain a workspace diff'
            );
        return this.runtime.execute(input);
    }

    async read(): Promise<Uint8Array | undefined> {
        return this.resultFile;
    }

    async run(command: string[], timeoutMs: number) {
        this.resultFile = undefined;
        const workspace = quote(this.workspaceDirectory);
        const git = quote(`${this.workspaceDirectory}/.git`);
        const cleanup = `if test -d ${workspace} && test ! -L ${workspace} && test -d ${git} && test ! -L ${git}; then rm -f ${quote(`${this.workspaceDirectory}/.git/workbench-eval-result.json`)}; fi`;
        const result = await this.command(
            [
                'sh',
                '-c',
                `trap ${quote(cleanup)} EXIT HUP INT TERM\n${command.map(quote).join(' ')}`,
            ],
            timeoutMs
        );
        const frame = /^\d{1,3}\npresent\n/.exec(result.stdout);
        this.resultFile = frame
            ? new TextEncoder().encode(result.stdout.slice(frame[0].length))
            : undefined;
        return result;
    }

    private async command(command: string[], timeoutMs: number) {
        const child = this.runtime.launch({
            command,
            cwd: this.workspaceDirectory,
            env: this.environment,
        });
        const output = child.stdout?.getReader();
        const errors = child.stderr?.getReader();
        const completion = Promise.all([
            child.exited,
            this.output(output),
            this.output(errors),
        ]);
        let timedOut = false;
        let finished = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => {
            try {
                this.runtime.cancel(child);
            } catch {}
            void output?.cancel().catch(() => {});
            void errors?.cancel().catch(() => {});
        };
        const deadline = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                timedOut = true;
                cancel();
                reject(new WorkbenchError('EVAL_CHECK_INFRA', 'Check timed out'));
            }, timeoutMs);
        });
        try {
            const [code, stdout] = await Promise.race([completion, deadline]);
            finished = true;
            if (timedOut)
                throw new WorkbenchError('EVAL_CHECK_INFRA', 'Check timed out');
            return { code, stdout };
        } finally {
            clearTimeout(timeout);
            if (!finished && !timedOut) cancel();
        }
    }

    private async output(reader?: {
        read(): Promise<
            | { done: true; value?: Uint8Array | undefined }
            | { done: false; value: Uint8Array }
        >;
        releaseLock(): void;
    }): Promise<string> {
        if (!reader) return '';
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let text = '';
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                text += decoder.decode(chunk.value, { stream: true });
            }
            return text + decoder.decode();
        } catch {
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Could not read check command output'
            );
        } finally {
            reader.releaseLock();
        }
    }
}
