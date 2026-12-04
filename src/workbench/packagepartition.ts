import type { SnapshotFile } from '../catalog/types.js';

/** Owns the boundary between runnable package content and the root eval set. */
export class PackagePartition {
    readonly content: SnapshotFile[] = [];
    readonly evals: SnapshotFile[] = [];

    constructor(files: SnapshotFile[]) {
        for (const file of files) {
            (PackagePartition.isEval(file.path) ? this.evals : this.content).push(file);
        }
    }

    static isEval(path: string): boolean {
        return path === 'evals' || path.startsWith('evals/');
    }
}
