import { rm } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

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
                if (attempt === EvalFolder.attempts) throw error;
                await setTimeout(attempt * 100);
            }
        }
    }
}
