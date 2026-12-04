import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { DiskAssetSource } from './disk.js';
import { TransferPlan } from './plan.js';
import { TransferRules } from './rules.js';

test('remote package and Git-listed workspace transfer selection both exclude eval material', async () => {
    const source = new DiskAssetSource();
    const plan = new TransferPlan(source, new TransferRules('fixture'));
    const root = resolve('test/fixtures/evals/.workbenches/example');
    const excluded: string[] = [];
    const packagePaths = await plan.selectPaths(
        { hostPath: root, kind: 'package' },
        excluded,
        []
    );
    expect(packagePaths).toContain('instructions.md');
    expect(packagePaths.some((path) => path.startsWith('evals/'))).toBe(false);
    expect(excluded).toContain('evals');
    source.git.files = async () => [
        'instructions.md',
        'evals/train/add-greeting/check',
        'evals/holdout/fix-total/prompt.md',
    ];
    expect(
        await plan.selectPaths({ hostPath: root, kind: 'workspace' }, [], [])
    ).toEqual(['instructions.md']);
});
