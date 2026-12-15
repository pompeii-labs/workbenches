import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../../runners/registry.js';
import { ExecutionPackage } from '../../workbench/executionpackage.js';
import { Workbench } from '../../workbench/workbench.js';
import { DockerBuildContext } from './build-context.js';

test('source and run-copy image contexts exclude evals and have the same content identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-image-context-'));
    const source = join(root, '.workbenches', 'example');
    const execution = new ExecutionPackage();
    let original: DockerBuildContext | undefined;
    let staged: DockerBuildContext | undefined;
    try {
        await mkdir(source, { recursive: true });
        await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
            recursive: true,
        });
        await writeFile(
            join(source, 'Dockerfile'),
            'FROM scratch\nCOPY . /workbench\n'
        );
        const loaded = await Workbench.load(source, RunnerRegistry.standard());
        const workbench = {
            ...loaded,
            manifest: {
                ...loaded.manifest,
                runtimes: { docker: { image: { build: 'Dockerfile' } } },
            },
        };
        original = await DockerBuildContext.stage(workbench);
        expect(original.excludedPaths).toContain('evals');
        expect(
            await stat(join(original.context, 'evals')).catch(() => undefined)
        ).toBeUndefined();
        staged = await DockerBuildContext.stage(await execution.stage(workbench));
        expect(
            await stat(join(staged.context, 'evals')).catch(() => undefined)
        ).toBeUndefined();
        expect(staged.digest).toBe(original.digest);
    } finally {
        await Promise.all([
            original?.cleanup(),
            staged?.cleanup(),
            execution.cleanup(),
            rm(root, { recursive: true, force: true }),
        ]);
    }
});
