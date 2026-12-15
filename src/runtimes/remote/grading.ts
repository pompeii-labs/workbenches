import { WorkspaceLinks } from '../staging/links.js';
import { quote } from '../staging/shell.js';
import { TarArchive, type TarEntry } from '../staging/tar.js';
import type { RemoteSandbox } from './runtime.js';

/** Captures a finished remote workspace for grading on the host. */
// biome-ignore lint/complexity/noStaticOnlyClass: stateless capture over a sandbox the runtime owns
export class RemoteGrading {
    /** Validates all entries before any archive can write through a linked parent. */
    static workspace(entries: TarEntry[], maximumBytes: number): TarEntry[] {
        const accepted: TarEntry[] = [];
        const kinds = new Map<string, TarEntry['type']>();
        let bytes = 0;
        for (const entry of entries) {
            validatePath(entry.name);
            if (entry.name.split('/').includes('.git')) continue;
            if (!['file', 'directory', 'symlink'].includes(entry.type))
                throw new Error(`Unsupported workspace hand-off file: ${entry.name}`);
            if (kinds.has(entry.name))
                throw new Error(`Duplicate workspace hand-off path: ${entry.name}`);
            kinds.set(entry.name, entry.type);
            if (entry.type === 'symlink') {
                const link = entry.link;
                if (!link || link.includes('\0'))
                    throw new Error(`Unsafe workspace symlink: ${entry.name}`);
                if (RemoteGrading.leaves(entry.name, link))
                    throw new Error(`Escaping workspace symlink: ${entry.name}`);
            }
            bytes += entry.content.byteLength;
            if (bytes > maximumBytes)
                throw new Error('Finished workspace exceeds the transfer safety limit');
            accepted.push({
                ...entry,
                mode: entry.mode & 0o777,
                content: entry.content.slice(),
            });
        }
        for (const entry of accepted) {
            const parts = entry.name.split('/');
            for (let depth = 1; depth < parts.length; depth++) {
                const kind = kinds.get(parts.slice(0, depth).join('/'));
                if (kind && kind !== 'directory')
                    throw new Error(`Unsafe workspace hand-off parent: ${entry.name}`);
            }
        }
        return accepted;
    }

    /** Whether a link is absolute or climbs out of the workspace. */
    private static leaves(path: string, link: string): boolean {
        if (link.startsWith('/')) return true;
        const parts = path.split('/').slice(0, -1);
        for (const part of link.split('/')) {
            if (part === '..') {
                if (!parts.pop()) return true;
            } else if (part !== '.' && part !== '') parts.push(part);
        }
        return false;
    }

    static async capture(
        sandbox: RemoteSandbox,
        workspaceDirectory: string,
        maximumBytes: number,
        onOmitted?: (path: string) => void
    ): Promise<TarEntry[]> {
        const archive = `/tmp/workbench-eval-finished-${crypto.randomUUID()}.tar.gz`;
        try {
            const result = await sandbox.run(
                [
                    `cd ${quote(workspaceDirectory)}`,
                    'unsupported=$(find . -name .git -prune -o ! -type f ! -type d ! -type l -print -quit)',
                    'test -z "$unsupported"',
                    `tar --exclude=.git -czf ${quote(archive)} .`,
                ].join(' && ')
            );
            if (result.code !== 0)
                throw new Error(
                    'Finished workspace contains unsupported files or could not be captured'
                );
            if ((await sandbox.fileSize(archive)) > maximumBytes)
                throw new Error('Finished workspace exceeds the transfer safety limit');
            const reader = (await sandbox.download(archive)).getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
                while (true) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    size += chunk.value.byteLength;
                    if (size > maximumBytes)
                        throw new Error(
                            'Finished workspace exceeds the transfer safety limit'
                        );
                    chunks.push(chunk.value);
                }
            } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
            }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            const tar = await TarArchive.gunzip(bytes, {
                maximumBytes: maximumBytes + 64 * 1024 * 1024,
            });
            const entries = tar.entries({ maximumBytes }).flatMap((entry) => {
                const name = entry.name.replace(/^\.\//, '').replace(/\/$/, '');
                if (!name || name === '.') return [];
                const inside = entry.link
                    ? WorkspaceLinks.relink(name, entry.link, workspaceDirectory)
                    : undefined;
                // RemoteGrading.workspace still refuses one that climbs out.
                if (inside !== undefined) return [{ ...entry, name, link: inside }];
                if (entry.link && RemoteGrading.leaves(name, entry.link)) {
                    if (!name.split('/').includes('.git')) onOmitted?.(name);
                    return [];
                }
                return [{ ...entry, name }];
            });
            return RemoteGrading.workspace(entries, maximumBytes);
        } finally {
            await RemoteGrading.releaseArchive(sandbox, archive);
        }
    }

    private static async releaseArchive(sandbox: RemoteSandbox, path: string) {
        if ((await sandbox.run(`rm -f ${quote(path)}`)).code !== 0)
            throw new Error('Could not release finished workspace archive');
    }
}

function validatePath(path: string): void {
    if (
        path.includes('\0') ||
        path.split('/').some((part) => !part || part === '.' || part === '..')
    )
        throw new Error(`Unsafe grading archive path: ${path}`);
}
