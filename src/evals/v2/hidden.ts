import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PortableWorkspace } from '../../runtimes/staging/portable.js';
import type { EvalFiles } from '../core/files.js';
import type { EvalV2Case } from '../core/v2/contracts.js';
import { EvalV2Hidden } from '../core/v2/hidden.js';

/** Shared staging contract for script checks and judge sessions. */
export class EvalV2HiddenFiles {
    constructor(
        private readonly files: EvalFiles,
        private readonly shared: string
    ) {}

    async write(
        entry: EvalV2Case,
        directory: string,
        reply: string,
        output?: string
    ): Promise<void> {
        for (const [path, file] of await new EvalV2Hidden(
            this.files,
            this.shared
        ).bundle(entry)) {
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
