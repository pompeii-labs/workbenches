import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type { EvalCase } from './core/contracts.js';
import { WorkbenchError } from './core/error.js';
import type { EvalBundle } from './core/files.js';
import { EvalGrader } from './core/grader.js';
import { EvalRuntime } from './core/runtime.js';
import { DiskEvalFiles } from './files.js';
import { EvalFolder } from './folder.js';

export class EvalCheck {
    constructor(
        private readonly runtime: Pick<
            PreparedRuntime,
            | 'workspaceDirectory'
            | 'environment'
            | 'launch'
            | 'cancel'
            | 'stageFiles'
            | 'stageBundle'
        >
    ) {}

    async run(entry: EvalCase) {
        const runtime = new EvalRuntime(
            this.runtime,
            this.runtime.stageFiles ? (bundle) => this.stage(bundle) : undefined
        );
        return new EvalGrader(new DiskEvalFiles(), runtime).grade(entry);
    }

    private async stage(bundle: EvalBundle) {
        const directory = await mkdtemp(join(tmpdir(), 'workbench-eval-grading-'));
        try {
            await mkdir(join(directory, 'check-files'));
            for (const [name, file] of bundle) {
                const path = join(directory, name);
                if (file.directory) {
                    await mkdir(path, { recursive: true });
                    continue;
                }
                await mkdir(dirname(path), { recursive: true });
                await writeFile(path, file.bytes, { mode: file.mode });
            }
            const staged = await this.runtime.stageFiles?.(directory);
            if (!staged)
                throw new WorkbenchError(
                    'EVAL_CHECK_STAGING_UNAVAILABLE',
                    'Runtime cannot stage hidden check files'
                );
            return {
                directory: staged.directory,
                release: async () => {
                    let failure: WorkbenchError | undefined;
                    try {
                        await staged.cleanup();
                    } catch {
                        failure ??= new WorkbenchError(
                            'EVAL_CHECK_INFRA',
                            'Runtime could not release the check bundle'
                        );
                    }
                    try {
                        await new EvalFolder(directory).remove();
                    } catch {
                        failure ??= new WorkbenchError(
                            'EVAL_CHECK_INFRA',
                            'Could not remove the local check bundle'
                        );
                    }
                    if (failure) throw failure;
                },
            };
        } catch (error) {
            // The staging error matters more than a folder left behind.
            await new EvalFolder(directory).remove().catch(() => undefined);
            throw error;
        }
    }
}
