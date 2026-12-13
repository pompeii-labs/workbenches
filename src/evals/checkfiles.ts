import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EvalCheckFiles as CoreCheckFiles } from './core/checkfiles.js';
import { WorkbenchError } from './core/error.js';
import { DiskEvalFiles } from './files.js';
import { EvalFolder } from './folder.js';

/** Materializes a core grading bundle for the runtime's disk file binding. */
export class EvalCheckFiles {
    private temporary: string | undefined;
    private readonly bundle: CoreCheckFiles;

    constructor(sources: readonly string[]) {
        this.bundle = new CoreCheckFiles(new DiskEvalFiles(), sources);
    }
    validate(): Promise<void> {
        return this.bundle.validate();
    }

    async prepare(check: string): Promise<string> {
        if (this.temporary)
            throw new WorkbenchError(
                'EVAL_CHECK_FILES_INVALID',
                'Check bundle is already prepared'
            );
        const files = await this.bundle.prepare(check);
        this.temporary = await mkdtemp(join(tmpdir(), 'workbench-eval-grading-'));
        await mkdir(join(this.temporary, 'check-files'));
        for (const [name, file] of files) {
            const path = join(this.temporary, name);
            if (file.directory) {
                await mkdir(path, { recursive: true });
                continue;
            }
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, file.bytes, { mode: file.mode });
        }
        return this.temporary;
    }

    async cleanup(): Promise<void> {
        await new EvalFolder(this.temporary).remove();
    }
}
