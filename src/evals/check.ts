import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import { quote } from '../runtimes/staging/shell.js';
import type { EvalCase } from './core/contracts.js';
import { WorkbenchError } from './core/error.js';
import { EvalGrader, type EvalGradingRuntime } from './core/grader.js';
import { DiskEvalFiles } from './files.js';

export class EvalCheck {
    constructor(
        private readonly runtime: Pick<
            PreparedRuntime,
            'workspaceDirectory' | 'environment' | 'launch' | 'cancel' | 'stageFiles'
        >
    ) {}

    async run(entry: EvalCase) {
        let resultFile: Uint8Array | undefined;
        const runtime: EvalGradingRuntime = {
            workspaceDirectory: this.runtime.workspaceDirectory,
            run: async (command, timeout) => {
                const workspace = quote(this.runtime.workspaceDirectory);
                const git = quote(`${this.runtime.workspaceDirectory}/.git`);
                const cleanup = `if test -d ${workspace} && test ! -L ${workspace} && test -d ${git} && test ! -L ${git}; then rm -f ${quote(`${this.runtime.workspaceDirectory}/.git/workbench-eval-result.json`)}; fi`;
                const result = await this.execute(
                    [
                        'sh',
                        '-c',
                        `trap ${quote(cleanup)} EXIT HUP INT TERM\n${command.map(quote).join(' ')}`,
                    ],
                    timeout
                );
                // The shell transports the result bytes before releasing its private directory.
                const frame = /^\d{1,3}\npresent\n/.exec(result.stdout);
                resultFile = frame
                    ? new TextEncoder().encode(result.stdout.slice(frame[0].length))
                    : undefined;
                return result;
            },
            read: async () => resultFile,
        };
        if (this.runtime.stageFiles)
            runtime.stage = async (bundle) => {
                const directory = await mkdtemp(
                    join(tmpdir(), 'workbench-eval-grading-')
                );
                try {
                    await mkdir(join(directory, 'check-files'));
                    for (const [name, file] of bundle) {
                        const path = join(directory, name);
                        if (file.directory) {
                            await mkdir(path, { recursive: true });
                            continue;
                        }
                        await mkdir(dirname(path), { recursive: true });
                        await writeFile(path, file.bytes, { mode: file.mode });
                    }
                    const staged = await this.runtime.stageFiles?.(directory);
                    if (!staged)
                        throw new WorkbenchError(
                            'EVAL_CHECK_STAGING_UNAVAILABLE',
                            'Runtime cannot stage hidden check files'
                        );
                    return {
                        directory: staged.directory,
                        release: async () => {
                            let failure: WorkbenchError | undefined;
                            try {
                                await staged.cleanup();
                            } catch {
                                failure ??= new WorkbenchError(
                                    'EVAL_CHECK_INFRA',
                                    'Runtime could not release the check bundle'
                                );
                            }
                            try {
                                await rm(directory, { recursive: true, force: true });
                            } catch {
                                failure ??= new WorkbenchError(
                                    'EVAL_CHECK_INFRA',
                                    'Could not remove the local check bundle'
                                );
                            }
                            if (failure) throw failure;
                        },
                    };
                } catch (error) {
                    await rm(directory, { recursive: true, force: true });
                    throw error;
                }
            };
        return new EvalGrader(new DiskEvalFiles(), runtime).grade(entry);
    }

    private async execute(command: string[], timeoutMs: number) {
        const child = this.runtime.launch({
            command,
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
