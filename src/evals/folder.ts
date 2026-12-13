import { rm } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { WorkbenchError } from './core/error.js';

/** A temporary folder an eval made. */
export class EvalFolder {
    private static readonly attempts = 6;

    constructor(private readonly path: string | undefined) {}

    /**
     * Docker Desktop can refuse removal for a moment after a container used the
     * folder, with ENOTEMPTY or EACCES, so removal retries.
     */
    async remove(): Promise<void> {
        if (!this.path) return;
        for (let attempt = 1; ; attempt++) {
            try {
                await rm(this.path, { recursive: true, force: true });
                return;
            } catch (error) {
                if (attempt === EvalFolder.attempts)
                    throw new WorkbenchError(
                        'EVAL_CLEANUP_FAILED',
                        `Could not remove ${this.path}: ${error instanceof Error ? error.message : String(error)}`
                    );
                await setTimeout(attempt * 100);
            }
        }
    }
}
