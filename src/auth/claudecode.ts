import { stripVTControlCharacters } from 'node:util';
import type { SpawnedRunner } from '../types.js';
import type { NativeSignIn } from './contracts.js';
import { AuthenticationRequiredError } from './error.js';

export interface ClaudeCodeSignInDependencies {
    launch(): SpawnedRunner;
    probe(): Promise<boolean>;
    cancel(child: SpawnedRunner): void;
}

/** Drives Claude Code's piped login without forwarding or retaining its output. */
export class ClaudeCodeSignIn {
    constructor(private readonly dependencies: ClaudeCodeSignInDependencies) {}

    async start(signal?: AbortSignal): Promise<NativeSignIn> {
        signal?.throwIfAborted();
        const child = this.dependencies.launch();
        const address = Promise.withResolvers<string>();
        let found = false;
        let submitted = false;
        let cancelled = false;
        let exited = false;
        const failure = () => new AuthenticationRequiredError('Sign-in not completed.');
        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            if (!exited) {
                try {
                    this.dependencies.cancel(child);
                } catch {}
            }
            address.reject(failure());
        };
        signal?.addEventListener('abort', cancel, { once: true });
        const consume = async (stream: ReadableStream<Uint8Array> | undefined) => {
            if (!stream) return;
            const reader = stream.getReader();
            const decoder = new TextDecoder();
            let pending = '';
            try {
                for (;;) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    // Once a URL is known, drain and discard, including echoed input.
                    if (found || submitted) continue;
                    pending = stripVTControlCharacters(
                        pending + decoder.decode(chunk.value, { stream: true })
                    ).slice(-16_384);
                    const url = pending.match(/https:\/\/[^\s<>"']+(?=[\s<>"'])/)?.[0];
                    if (url) {
                        found = true;
                        pending = '';
                        address.resolve(url);
                    }
                }
                if (!found && !submitted) {
                    const url = pending.match(/https:\/\/[^\s<>"']+/)?.[0];
                    if (url) {
                        found = true;
                        address.resolve(url);
                    }
                }
            } catch {
                address.reject(failure());
            } finally {
                reader.releaseLock();
            }
        };
        void consume(child.stdout);
        void consume(child.stderr);
        const done = child.exited
            .then(async () => {
                exited = true;
                const authenticated = await this.dependencies.probe();
                if (cancelled || !authenticated) throw failure();
            })
            .catch(() => {
                throw failure();
            })
            .finally(() => signal?.removeEventListener('abort', cancel));
        // Starting can fail before a URL, or completion can fail while the host answers.
        void done.catch(() => {});
        void done.finally(() => address.reject(failure())).catch(() => {});
        try {
            const url = await address.promise;
            return {
                url,
                needsCode: true,
                submit: (code) => {
                    if (submitted) throw new Error('Sign-in code already submitted');
                    if (cancelled || exited) throw failure();
                    if (!child.stdin) throw failure();
                    submitted = true;
                    try {
                        child.stdin.write(`${code}\n`);
                        child.stdin.flush?.();
                    } catch {
                        throw failure();
                    }
                },
                done,
                cancel,
            };
        } catch {
            cancel();
            throw failure();
        }
    }
}
