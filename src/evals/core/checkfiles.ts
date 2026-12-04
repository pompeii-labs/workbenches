import { join } from '../../runners/files/paths.js';
import { quote } from '../../runtimes/staging/shell.js';
import { WorkbenchError } from './error.js';
import type { EvalFile, EvalFileDetails, EvalFiles } from './files.js';

/** Validates and merges the hidden grading bundle without materializing it. */
export class EvalCheckFiles {
    constructor(
        private readonly files: EvalFiles,
        private readonly sources: readonly string[]
    ) {}

    async validate(): Promise<void> {
        await this.entries();
    }

    async prepare(check: string): Promise<Map<string, EvalFile>> {
        const files = await this.entries();
        if ((await this.files.stat(check))?.kind !== 'file')
            throw new WorkbenchError(
                'EVAL_CHECK_FILES_INVALID',
                'Check must be a regular file'
            );
        const bundle = new Map<string, EvalFile>();
        bundle.set('check', { bytes: await this.files.read(check), mode: 0o700 });
        for (const [name, file] of files)
            bundle.set(
                `check-files/${name}`,
                file.directory
                    ? { bytes: new Uint8Array(), mode: 0o755, directory: true }
                    : {
                          bytes: await this.files.read(file.path),
                          mode: (await this.files.stat(file.path))?.mode ?? 0o644,
                      }
            );
        const directories = [
            '#!/bin/sh',
            'set -eu',
            'root="$(dirname "$0")/check-files"',
            ...[...files]
                .filter(([, file]) => file.directory)
                .map(([name]) => `mkdir -p "$root"/${quote(name)}`),
        ];
        bundle.set('directories', {
            bytes: new TextEncoder().encode(`${directories.join('\n')}\n`),
            mode: 0o644,
        });
        return bundle;
    }

    private async entries() {
        const merged = new Map<string, { path: string; directory: boolean }>();
        for (const source of this.sources) {
            let root: EvalFileDetails | undefined;
            try {
                root = await this.files.stat(source);
            } catch {
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_INVALID',
                    `Cannot inspect check files: ${source}`
                );
            }
            if (!root) continue;
            if (root.kind !== 'directory')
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
        merged: Map<string, { path: string; directory: boolean }>
    ): Promise<void> {
        for (const name of (await this.files.list(join(root, prefix))).toSorted()) {
            const relative = join(prefix, name);
            const path = join(root, relative);
            const entry = await this.files.stat(path);
            if (!entry || (entry.kind !== 'file' && entry.kind !== 'directory'))
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_INVALID',
                    `Check files must not contain links or special files: ${relative}`
                );
            const existing = merged.get(relative);
            if (existing && (!existing.directory || entry.kind !== 'directory'))
                throw new WorkbenchError(
                    'EVAL_CHECK_FILES_CONFLICT',
                    `Shared and case check files conflict: ${relative}`
                );
            merged.set(relative, { path, directory: entry.kind === 'directory' });
            if (entry.kind === 'directory') await this.walk(root, relative, merged);
        }
    }
}
