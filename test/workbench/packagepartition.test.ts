import { expect, test } from 'bun:test';
import { PackagePartition } from '../../src/workbench/packagepartition.js';

test('only the root evals path belongs to the eval set', () => {
    const files = [
        'evals',
        'evals/a.md',
        'skills/x/evals/a.md',
        'evals.md',
        'evalstuff/a.md',
    ].map((path) => ({
        path,
        bytes: new Uint8Array(),
        executable: false,
    }));
    const partition = new PackagePartition(files);
    expect(partition.evals.map((file) => file.path)).toEqual(['evals', 'evals/a.md']);
    expect(partition.content.map((file) => file.path)).toEqual([
        'skills/x/evals/a.md',
        'evals.md',
        'evalstuff/a.md',
    ]);
});
