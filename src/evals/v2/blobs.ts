import { RepositoryCredentials } from '../../repositories/credentials.js';
import { EvalV2BlobInput } from './blobinput.js';

/** Reads every selected blob over one bounded Git batch stream. */
export class EvalV2Blobs {
    constructor(private readonly environment: Record<string, string | undefined>) {}

    async *read(
        directory: string,
        entries: { object: string; size: number }[],
        signal?: AbortSignal
    ): AsyncGenerator<Uint8Array> {
        signal?.throwIfAborted();
        const child = Bun.spawn(['git', 'cat-file', '--batch'], {
            cwd: directory,
            env: new RepositoryCredentials(this.environment).controlEnvironment(),
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'ignore',
        });
        const reader = child.stdout.getReader();
        const input = new EvalV2BlobInput({
            async next() {
                const result = await reader.read();
                return result.done
                    ? { done: true, value: undefined }
                    : { done: false, value: result.value };
            },
        });
        const timeout = setTimeout(() => child.kill(), 120000);
        const abort = () => child.kill();
        signal?.addEventListener('abort', abort, { once: true });
        try {
            child.stdin.write(entries.map((entry) => `${entry.object}\n`).join(''));
            child.stdin.end();
            for (const entry of entries) {
                const header = await input.line();
                if (header !== `${entry.object} blob ${entry.size}`)
                    throw new Error(
                        `Git object size or identity changed: ${entry.object}`
                    );
                const bytes = new Uint8Array(entry.size);
                let offset = 0;
                for await (const chunk of input.body(entry.size)) {
                    bytes.set(chunk, offset);
                    offset += chunk.length;
                }
                if ((await input.line()) !== '')
                    throw new Error('Invalid git blob delimiter');
                yield bytes;
            }
            if (await child.exited) throw new Error('Git batch failed');
        } finally {
            signal?.removeEventListener('abort', abort);
            clearTimeout(timeout);
            child.kill();
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
            await child.exited;
        }
    }
}
