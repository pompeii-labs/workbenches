import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { ExecutionPackage } from '../../src/workbench/executionpackage.js';
import { Workbench } from '../../src/workbench/workbench.js';

test('execution drops root evals while retaining a skill evals directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-execution-package-'));
    const execution = new ExecutionPackage();
    const directory = join(root, '.workbenches/example');
    try {
        await cp(resolve('test/fixtures/evals/.workbenches/example'), directory, {
            recursive: true,
        });
        await mkdir(join(directory, 'skills/x/evals'), { recursive: true });
        await writeFile(
            join(directory, 'skills/x/evals/a.md'),
            'ordinary skill content'
        );
        const source = await Workbench.load(directory, RunnerRegistry.standard());
        const staged = await execution.stage(source);
        expect(
            await stat(join(staged.packageDirectory, 'evals')).catch(() => null)
        ).toBeNull();
        expect(
            await readFile(join(staged.packageDirectory, 'skills/x/evals/a.md'), 'utf8')
        ).toBe('ordinary skill content');
        expect(await stat(join(directory, 'evals'))).toBeDefined();
    } finally {
        await execution.cleanup();
        await rm(root, { recursive: true, force: true });
    }
});
