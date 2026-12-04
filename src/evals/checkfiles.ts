import {
    chmod,
    copyFile,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    rm,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { quote } from '../runtimes/staging/shell.js';
import { WorkbenchError } from './error.js';

interface CheckFile {
    path: string;
    directory: boolean;
}

/** Owns the hidden grading bundle, created only after the agent stops. */
export class EvalCheckFiles {
    private temporary: string | undefined;

    constructor(private readonly sources: readonly string[]) {}

    async validate(): Promise<void> {
        await this.entries();
    }

    async prepare(check: string): Promise<string> {
        if (this.temporary)
            throw new WorkbenchError(
                'EVAL_CHECK_FILES_INVALID',
                'Check bundle is already prepared'
            );
        const files = await this.entries();
        const details = await lstat(check);
        if (!details.isFile() || details.isSymbolicLink())
            throw new WorkbenchError(
                'EVAL_CHECK_FILES_INVALID',
                'Check must be a regular file'
            );
        this.temporary = await mkdtemp(join(tmpdir(), 'workbench-eval-grading-'));
        const support = join(this.temporary, 'check-files');
        await mkdir(support);
        await copyFile(check, join(this.temporary, 'check'));
        await chmod(join(this.temporary, 'check'), 0o700);
        for (const [name, file] of files) {
            const target = join(support, name);
            await mkdir(file.directory ? target : dirname(target), { recursive: true });
            if (!file.directory) await copyFile(file.path, target);
        }
        const directories = [
            '#!/bin/sh',
            'set -eu',
            'root="$(dirname "$0")/check-files"',
            ...[...files]
                .filter(([, file]) => file.directory)
                .map(([name]) => `mkdir -p "$root"/${quote(name)}`),
        ];
        await writeFile(
            join(this.temporary, 'directories'),
            `${directories.join('\n')}\n`
        );
        return this.temporary;
    }

    async cleanup(): Promise<void> {
        if (this.temporary) await rm(this.temporary, { recursive: true, force: true });
    }

    private async entries(): Promise<Map<string, CheckFile>> {
        const merged = new Map<string, CheckFile>();
        for (const source of this.sources) {
            const root = await lstat(source).catch((error: unknown) => {
                if (
                    error instanceof Error &&
                    'code' in error &&
                    error.code === 'ENOENT'
                )
                    return undefined;
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_INVALID',
                    `Cannot inspect check files: ${source}`
                );
            });
            if (!root) continue;
            if (!root.isDirectory() || root.isSymbolicLink())
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_INVALID',
                    `Check files must be a directory without symlinks: ${source}`
                );
            await this.walk(source, '', merged);
        }
        return merged;
    }

    private async walk(
        root: string,
        prefix: string,
        merged: Map<string, CheckFile>
    ): Promise<void> {
        for (const name of (await readdir(join(root, prefix))).toSorted()) {
            const relative = join(prefix, name);
            const path = join(root, relative);
            const entry = await lstat(path);
            if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_INVALID',
                    `Check files must not contain links or special files: ${relative}`
                );
            const existing = merged.get(relative);
            if (existing && (!existing.directory || !entry.isDirectory()))
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_CONFLICT',
                    `Shared and case check files conflict: ${relative}`
                );
            merged.set(relative, { path, directory: entry.isDirectory() });
            if (entry.isDirectory()) await this.walk(root, relative, merged);
        }
    }
}
