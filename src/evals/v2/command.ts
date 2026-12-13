import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import type { PreparedRuntime } from '../../runtimes/contracts.js';
import { quote } from '../../runtimes/staging/shell.js';
import type { SpawnedRunner } from '../../types.js';
import type { EvalV2ScriptExecution } from '../core/v2/scripts.js';

/** Owns one command's deadline, bounded output and complete process-group lifetime. */
export class EvalV2CommandExecution implements EvalV2ScriptExecution {
    constructor(
        private readonly runtime: PreparedRuntime,
        private readonly directory: string,
        private readonly host: boolean,
        private readonly signal?: AbortSignal,
        private readonly environment: Record<string, string> = {},
        private readonly onProcess?: (pid: number) => () => void
    ) {}

    async run(command: string, timeoutMs: number, reported: boolean) {
        this.signal?.throwIfAborted();
        const resultPath = `${this.directory}/result${crypto.randomUUID()}.json`;
        const endedPath = `${resultPath}.ended`;
        const signalPath = `${resultPath}.signal`;
        const environment = {
            ...this.runtime.environment,
            ...this.environment,
            CASE: `${this.directory}/case`,
            SHARED: `${this.directory}/shared`,
            REPLY: `${this.directory}/reply`,
            OUTPUT: `${this.directory}/output`,
            RESULT: reported ? resultPath : undefined,
        };
        const invocation = {
            command: [
                'sh',
                '-c',
                [
                    `sh -c ${quote(`exec 2>&1\n${command}\n`)} &`,
                    'child=$!',
                    `wait "$child" 2>${quote(signalPath)}`,
                    'code=$?',
                    `printf '%s\\n' "$code" > ${quote(endedPath)}`,
                    'exit 0',
                ].join('\n'),
            ],
            cwd: this.runtime.workspaceDirectory,
            env: environment,
        };
        let stop: () => void | Promise<void>;
        let child: SpawnedRunner;
        let termination: string | undefined;
        let group: number | undefined;
        if (this.host) {
            const process = spawn('sh', ['-c', `exec 2>&1\n${command}\n`], {
                cwd: invocation.cwd,
                env: environment,
                detached: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            group = process.pid;
            const exited = new Promise<number>((resolve, reject) => {
                process.once('error', reject);
                process.once('exit', (code, signal) => {
                    termination = signal ?? undefined;
                    resolve(code ?? (signal ? 128 : -1));
                });
            });
            child = {
                stdout: Readable.toWeb(process.stdout),
                stderr: Readable.toWeb(process.stderr),
                exited,
            };
            stop = async () => {
                if (process.pid) {
                    try {
                        globalThis.process.kill(-process.pid, 'SIGKILL');
                    } catch (error) {
                        if (
                            !(
                                error instanceof Error &&
                                'code' in error &&
                                error.code === 'ESRCH'
                            )
                        )
                            throw error;
                    }
                    await this.stopped(process.pid);
                }
            };
        } else {
            child = this.runtime.launch(invocation);
            stop = () => this.runtime.cancel(child);
        }
        let output = new Uint8Array(0);
        const read = async (stream?: ReadableStream<Uint8Array>) => {
            if (!stream) return;
            const reader = stream.getReader();
            try {
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    const tail = next.value.subarray(
                        Math.max(0, next.value.length - 16384)
                    );
                    const joined = new Uint8Array(
                        Math.min(16384, output.length + tail.length)
                    );
                    const retained = Math.min(
                        output.length,
                        joined.length - tail.length
                    );
                    joined.set(output.subarray(output.length - retained));
                    joined.set(tail, retained);
                    output = joined;
                }
            } finally {
                reader.releaseLock();
            }
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort: (() => void) | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`Command timed out after ${timeoutMs} ms`)),
                timeoutMs
            );
            abort = () =>
                reject(this.signal?.reason ?? new Error('Evaluation cancelled'));
            this.signal?.addEventListener('abort', abort, { once: true });
        });
        const streams = Promise.all([read(child.stdout), read(child.stderr)]);
        // Stop descendants immediately on exit, before waiting for inherited output pipes.
        const completion = child.exited.then(async (code) => {
            await stop();
            await streams;
            return code;
        });
        let failed = false;
        let release: (() => void) | undefined;
        try {
            if (group) release = this.onProcess?.(group);
            let code = await Promise.race([completion, deadline]);
            if (!this.host) {
                const ending = await this.ending(code, endedPath, signalPath);
                code = ending.code;
                termination = ending.signal;
            }
            const text = new TextDecoder().decode(output);
            const ending = {
                code,
                output: text,
                ...(termination ? { signal: termination } : {}),
            };
            if (!reported || termination || code !== 0) return ending;
            const result = await this.runtime.execute({
                command: [
                    'sh',
                    '-c',
                    `if test -e ${quote(resultPath)} || test -L ${quote(resultPath)}; then
test -f ${quote(resultPath)} && test ! -L ${quote(resultPath)} || { printf 'RESULT must be a regular file\\n' >&2; exit 1; }
cat ${quote(resultPath)}
else exit 2; fi`,
                ],
                cwd: this.runtime.workspaceDirectory,
                env: this.runtime.environment,
            });
            if (result.code === 2) return ending;
            if (result.code)
                throw new Error(
                    `Cannot read RESULT: exit ${result.code}: ${result.stderr}`
                );
            return { ...ending, result: result.stdout };
        } catch (error) {
            failed = true;
            throw Object.assign(
                new Error(error instanceof Error ? error.message : String(error)),
                {
                    output: new TextDecoder().decode(output),
                }
            );
        } finally {
            clearTimeout(timer);
            if (abort) this.signal?.removeEventListener('abort', abort);
            const stopped = Promise.resolve().then(stop);
            await stopped.catch(() => undefined);
            await completion.catch(() => undefined);
            await streams.catch(() => undefined);
            await stopped.catch((error: unknown) => {
                if (!failed) throw error;
            });
            release?.();
        }
    }

    private async stopped(group: number): Promise<void> {
        for (let attempt = 0; attempt < 100; attempt++) {
            const child = Bun.spawn(['ps', '-A', '-o', 'pgid=,stat='], {
                env: { PATH: process.env.PATH },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const text = await new Response(child.stdout).text();
            const errors = await new Response(child.stderr).text();
            if (await child.exited)
                throw new Error(`Cannot verify command cleanup: ${errors}`);
            const live = text.split('\n').some((line) => {
                const [pid, state] = line.trim().split(/\s+/);
                return Number(pid) === group && state && !state.startsWith('Z');
            });
            if (!live) return;
            await Bun.sleep(10);
        }
        throw new Error(`Command process group ${group} did not stop after SIGKILL`);
    }

    private async ending(code: number, path: string, signalPath: string) {
        if (code !== 0) throw new Error(`Command supervisor ended with exit ${code}`);
        const result = await this.runtime.execute({
            command: [
                'sh',
                '-c',
                `cat ${quote(path)} && tail -c 16384 ${quote(signalPath)}`,
            ],
            cwd: this.runtime.workspaceDirectory,
            env: this.runtime.environment,
        });
        if (result.code)
            throw new Error(
                `Cannot read command termination: exit ${result.code}: ${result.stderr}`
            );
        const match = /^(\d{1,3})\n([\s\S]*)$/.exec(result.stdout);
        if (!match?.[1] || Number(match[1]) > 255)
            throw new Error('Invalid command termination record');
        const signal = match[2]?.trim() || undefined;
        return { code: Number(match[1]), signal };
    }
}
