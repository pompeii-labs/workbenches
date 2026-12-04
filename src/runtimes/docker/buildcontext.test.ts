import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvalPackage } from '../../evals/package.js';
import { RunnerRegistry } from '../../runners/registry.js';
import { ExecutionPackage } from '../../workbench/executionpackage.js';
import { Workbench } from '../../workbench/workbench.js';
import { DockerBuildContext } from './build-context.js';

test('source and run-copy image contexts exclude evals and have identical content identities', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-image-context-'));
    const source = join(root, '.workbenches', 'example');
    const execution = new ExecutionPackage();
    const comparison = new ExecutionPackage();
    let packages: EvalPackage | undefined;
    let original: DockerBuildContext | undefined;
    let staged: DockerBuildContext | undefined;
    let frozen: DockerBuildContext | undefined;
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
        packages = new EvalPackage(workbench);
        await packages.freeze();
        frozen = await DockerBuildContext.stage(
            await comparison.stage(packages.arm('workbench'))
        );
        expect(frozen.digest).toBe(original.digest);
    } finally {
        await Promise.all([
            original?.cleanup(),
            staged?.cleanup(),
            frozen?.cleanup(),
            execution.cleanup(),
            comparison.cleanup(),
            packages?.cleanup(),
            rm(root, { recursive: true, force: true }),
        ]);
    }
});
