import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PortableWorkspace } from '../runtimes/staging/portable.js';
import type { EvalCase } from './core/contracts.js';
import type { EvalFiles } from './core/files.js';
import { EvalHidden } from './core/hidden.js';

/** Shared staging contract for script checks and judge sessions. */
export class EvalHiddenFiles {
    constructor(
        private readonly files: EvalFiles,
        private readonly shared: string
    ) {}

    async write(
        entry: EvalCase,
        directory: string,
        reply: string,
        output?: string
    ): Promise<void> {
        for (const [path, file] of await new EvalHidden(this.files, this.shared).bundle(
            entry
        )) {
            const target = join(directory, path);
            if (file.directory) await mkdir(target, { recursive: true });
            else {
                await mkdir(dirname(target), { recursive: true });
                await writeFile(target, file.bytes, { mode: file.mode });
            }
        }
        await writeFile(join(directory, 'reply'), reply);
        await mkdir(join(directory, 'output'), { recursive: true });
        if (output)
            await new PortableWorkspace().copy(output, join(directory, 'output'));
    }
}
