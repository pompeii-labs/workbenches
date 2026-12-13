import { lstat, readdir, readFile } from 'node:fs/promises';
import type { EvalFileDetails, EvalFiles } from './core/files.js';

export class DiskEvalFiles implements EvalFiles {
    async stat(path: string): Promise<EvalFileDetails | undefined> {
        const details = await lstat(path).catch((error: unknown) => {
            if (
                error instanceof Error &&
                'code' in error &&
                (error.code === 'ENOENT' || error.code === 'ENOTDIR')
            )
                return undefined;
            throw error;
        });
        if (!details) return undefined;
        return {
            kind: details.isSymbolicLink()
                ? 'symlink'
                : details.isFile()
                  ? 'file'
                  : details.isDirectory()
                    ? 'directory'
                    : 'other',
            mode: details.mode,
        };
    }

    list(path: string): Promise<string[]> {
        return readdir(path);
    }
    read(path: string): Promise<Uint8Array> {
        return readFile(path);
    }
}
