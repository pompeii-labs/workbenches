import { join } from 'node:path';
import { WorkbenchError } from '../core/error.js';
import type { EvalV2Tree } from '../core/v2/starting.js';
import { EvalV2Blobs } from './blobs.js';

/** Reads and checks raw Git blobs without checkout filters or fetched history. */
export class EvalV2RepositoryTree {
    constructor(private readonly environment: Record<string, string | undefined>) {}

    async read(
        directory: string,
        listing: string,
        repository: string,
        signal?: AbortSignal
    ): Promise<EvalV2Tree> {
        const files = new Map<
            string,
            { bytes: Uint8Array; mode: number; link?: string }
        >();
        const entries: { path: string; mode: string; object: string; size: number }[] =
            [];
        let size = 0;
        for (const record of listing.split('\0').filter(Boolean)) {
            const match = /^([0-9]+) (\w+) ([a-f0-9]+)\s+([0-9-]+)\t([\s\S]+)$/.exec(
                record
            );
            if (!match) throw new Error('Invalid git tree');
            const [, mode, kind, object, bytes, path] = match;
            if (!path || !mode || !object) throw new Error('Invalid git entry');
            if (kind !== 'blob' || mode === '160000')
                this.unsafe(path, 'Submodules are not supported');
            this.path(path);
            const length = Number(bytes);
            size += length;
            entries.push({ path, mode, object, size: length });
        }
        if (size > 500 * 1024 * 1024)
            throw new WorkbenchError(
                'EVAL_REPOSITORY_TOO_LARGE',
                `${repository} has ${size} bytes of files; the limit is 500 MiB`
            );
        let index = 0;
        for await (const bytes of new EvalV2Blobs(this.environment).read(
            directory,
            entries,
            signal
        )) {
            const entry = entries[index++];
            if (!entry) throw new Error('Unexpected Git blob');
            if (bytes.length !== entry.size) throw new Error('Git object size changed');
            if (
                /^version https:\/\/git-lfs.github.com\/spec\/v1(?:\r?\n|$)/.test(
                    this.text(bytes.subarray(0, 128))
                )
            )
                this.unsafe(entry.path, 'Git LFS pointers are not supported');
            if (entry.mode === '120000') {
                const link = this.text(bytes);
                this.link(entry.path, link);
                files.set(entry.path, { bytes, mode: 0o777, link });
            } else
                files.set(entry.path, {
                    bytes,
                    mode: entry.mode === '100755' ? 0o755 : 0o644,
                });
        }
        for (const [path, file] of files) {
            if (file.link === undefined) continue;
            const pending = path.split('/');
            const resolved: string[] = [];
            let followed = 0;
            while (pending.length) {
                const part = pending.shift();
                if (!part || part === '.') continue;
                if (part === '..') {
                    if (!resolved.length)
                        this.unsafe(path, 'Symlink leaves the repository');
                    resolved.pop();
                    continue;
                }
                resolved.push(part);
                const link = files.get(resolved.join('/'))?.link;
                if (link === undefined) continue;
                if (++followed > 40) break;
                resolved.pop();
                pending.unshift(...link.split('/'));
            }
        }
        return { files, directories: new Map() };
    }

    private path(path: string): void {
        if (
            path.startsWith('/') ||
            path.includes('\\') ||
            /^[a-z]:/i.test(path) ||
            path.split('/').some((part) => part === '..' || part === '.git')
        )
            this.unsafe(path, 'Unsafe repository path');
    }

    private link(path: string, link: string): void {
        if (
            !link ||
            link.includes('\0') ||
            link.startsWith('/') ||
            link.includes('\\') ||
            /^[a-z]:/i.test(link)
        )
            this.unsafe(path, 'Symlink leaves the repository');
        const target = join(path, '..', link);
        if (target === '..' || target.startsWith('../'))
            this.unsafe(path, 'Symlink leaves the repository');
    }

    private unsafe(path: string, reason: string): never {
        throw new WorkbenchError('EVAL_REPOSITORY_UNSAFE', `${reason}: ${path}`);
    }

    private text(bytes: Uint8Array): string {
        return new TextDecoder().decode(bytes);
    }
}
