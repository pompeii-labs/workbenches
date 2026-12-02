import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { ExecutionPackage } from './executionpackage.js';
import { Workbench } from './workbench.js';

test('local run packages exclude evals while preserving external image context paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-package-staging-'));
    const source = join(root, '.workbenches', 'example');
    const execution = new ExecutionPackage();
    let stagedDirectory: string | undefined;
    try {
        await mkdir(source, { recursive: true });
        await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
            recursive: true,
        });
        await writeFile(join(root, 'Dockerfile'), 'FROM scratch\n');
        const workbench = await Workbench.load(source, RunnerRegistry.standard());
        const staged = await execution.stage({
            ...workbench,
            manifest: {
                ...workbench.manifest,
                runtimes: {
                    image: { image: { build: '../../Dockerfile', context: '../..' } },
                },
            },
        });
        stagedDirectory = staged.packageDirectory;
        expect(
            await stat(join(staged.packageDirectory, 'evals')).catch(() => undefined)
        ).toBeUndefined();
        expect((await stat(join(source, 'evals/eval.yml'))).isFile()).toBe(true);
        const image = staged.manifest.runtimes?.image?.image;
        if (!image || typeof image === 'string')
            throw new Error('Missing staged build configuration');
        expect(resolve(staged.packageDirectory, image.build)).toBe(
            join(root, 'Dockerfile')
        );
        expect(resolve(staged.packageDirectory, image.context ?? '.')).toBe(root);
    } finally {
        await execution.cleanup();
        if (stagedDirectory)
            expect(await stat(stagedDirectory).catch(() => undefined)).toBeUndefined();
        await rm(root, { recursive: true, force: true });
    }
});
