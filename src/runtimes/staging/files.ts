import type { RuntimeStagedFiles } from '../contracts.js';

/** A provider-owned late file binding, released once even when cleanup overlaps. */
export class StagedRuntimeFiles implements RuntimeStagedFiles {
    private released: Promise<void> | undefined;

    constructor(
        readonly directory: string,
        private readonly owner: { releaseFiles(directory: string): Promise<void> }
    ) {}

    cleanup(): Promise<void> {
        this.released ??= this.owner.releaseFiles(this.directory);
        return this.released;
    }
}
