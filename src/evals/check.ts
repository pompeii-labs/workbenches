import type { ReadableStreamDefaultReader } from 'node:stream/web';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import { quote } from '../runtimes/staging/shell.js';
import { EvalCheckFiles } from './checkfiles.js';
import type { EvalCase } from './contracts.js';
import { WorkbenchError } from './error.js';
import { GradeResult } from './grade.js';

/** Runs checks in the discarded grading workspace, keeping grading files inside Git metadata. */
export class EvalCheck {
    constructor(
        private readonly runtime: Pick<
            PreparedRuntime,
            'workspaceDirectory' | 'environment' | 'launch' | 'cancel' | 'stageFiles'
        >
    ) {}

    async run(entry: EvalCase): Promise<GradeResult> {
        if (!this.runtime.stageFiles)
            throw new WorkbenchError(
                'EVAL_CHECK_STAGING_UNAVAILABLE',
                'Runtime cannot stage hidden check files'
            );
        const bundle = new EvalCheckFiles(entry.checkFiles ?? []);
        let grade: GradeResult | undefined;
        let failure: WorkbenchError | undefined;
        let staged:
            | Awaited<ReturnType<NonNullable<PreparedRuntime['stageFiles']>>>
            | undefined;
        try {
            staged = await this.runtime.stageFiles(await bundle.prepare(entry.check));
            grade = await this.execute(entry, staged.directory);
        } catch (error) {
            failure =
                error instanceof WorkbenchError
                    ? error
                    : new WorkbenchError(
                          'EVAL_CHECK_INFRA',
                          `Runtime could not stage or execute the check bundle: ${error instanceof Error ? error.message : String(error)}`
                      );
        } finally {
            try {
                await staged?.cleanup();
            } catch {
                failure ??= new WorkbenchError(
                    'EVAL_CHECK_INFRA',
                    'Runtime could not release the check bundle'
                );
            } finally {
                try {
                    await bundle.cleanup();
                } catch {
                    failure ??= new WorkbenchError(
                        'EVAL_CHECK_INFRA',
                        'Could not remove the local check bundle'
                    );
                }
            }
        }
        if (failure) throw failure;
        if (!grade)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Check did not return a grade'
            );
        return grade;
    }

    private async execute(entry: EvalCase, directory: string): Promise<GradeResult> {
        const script = [
            'set -eu',
            `test -d ${quote(this.runtime.workspaceDirectory)} && test ! -L ${quote(this.runtime.workspaceDirectory)}`,
            `test -d ${quote(`${this.runtime.workspaceDirectory}/.git`)} && test ! -L ${quote(`${this.runtime.workspaceDirectory}/.git`)}`,
            `root=$(mktemp -d ${quote(`${this.runtime.workspaceDirectory}/.git/workbench-eval-check-XXXXXX`)})`,
            'trap \'rm -rf "$root"\' EXIT HUP INT TERM',
            `cp -R ${quote(`${directory}/.`)} "$root/"`,
            'chmod u+rwx "$root"',
            'mkdir -p "$root/check-files"',
            'chmod -R u+rwX "$root/check-files"',
            'sh "$root/directories"',
            'chmod 700 "$root/check"',
            `cd ${quote(this.runtime.workspaceDirectory)}`,
            'set +e',
            'WORKBENCH_EVAL_RESULT="$root/result.json" "$root/check" > "$root/output" 2>&1',
            'code=$?',
            'set -e',
            'printf "%s\\n" "$code"',
            'if test -e "$root/result.json" || test -L "$root/result.json"; then printf "present\\n"; test -f "$root/result.json"; cat "$root/result.json"; else printf "absent\\n"; fi',
        ].join('\n');
        const child = this.runtime.launch({
            command: ['sh', '-c', script],
            cwd: this.runtime.workspaceDirectory,
            env: this.runtime.environment,
        });
        const output = child.stdout?.getReader();
        const errors = child.stderr?.getReader();
        const completion = Promise.all([
            child.exited,
            this.read(output),
            this.read(errors),
        ]);
        let timedOut = false;
        let finished = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
                timedOut = true;
                try {
                    this.runtime.cancel(child);
                } catch {}
                void output?.cancel().catch(() => {});
                void errors?.cancel().catch(() => {});
                reject(new WorkbenchError('EVAL_CHECK_INFRA', 'Check timed out'));
            }, entry.timeoutMinutes * 60000);
        });
        try {
            const [code, stdout] = await Promise.race([completion, deadline]);
            finished = true;
            if (timedOut || code !== 0)
                throw new WorkbenchError(
                    'EVAL_CHECK_INFRA',
                    timedOut ? 'Check timed out' : 'Check workspace preparation failed'
                );
            const newline = stdout.indexOf('\n');
            const exit = Number(stdout.slice(0, newline));
            if (
                newline < 0 ||
                !/^\d{1,3}$/.test(stdout.slice(0, newline)) ||
                !Number.isInteger(exit) ||
                exit > 255
            )
                throw new WorkbenchError(
                    'EVAL_CHECK_INFRA',
                    'Missing check exit status'
                );
            const payload = stdout.slice(newline + 1);
            if (payload === 'absent\n') return GradeResult.parse(undefined, exit);
            if (!payload.startsWith('present\n'))
                throw new WorkbenchError(
                    'EVAL_CHECK_INFRA',
                    'Missing check result status'
                );
            const body = payload.slice('present\n'.length);
            let result: unknown;
            try {
                result = JSON.parse(body);
            } catch {
                throw new WorkbenchError(
                    'EVAL_GRADE_INVALID',
                    'Check result is not JSON'
                );
            }
            return GradeResult.parse(result, exit);
        } finally {
            clearTimeout(timeout);
            if (!finished && !timedOut) {
                try {
                    this.runtime.cancel(child);
                } catch {}
                void output?.cancel().catch(() => {});
                void errors?.cancel().catch(() => {});
            }
        }
    }

    private async read(
        reader?: ReadableStreamDefaultReader<Uint8Array>
    ): Promise<string> {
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
