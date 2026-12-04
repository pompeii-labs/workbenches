import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../../runners/registry.js';
import { ExecutionPackage } from '../../workbench/executionpackage.js';
import { Workbench } from '../../workbench/workbench.js';
import { DockerMountPlan } from './mounts.js';

test('masks the source package inside a workspace with the eval-free run package', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'workbench-eval-mounts-'));
    const source = join(workspace, '.workbenches', 'example');
    const execution = new ExecutionPackage();
    try {
        await mkdir(source, { recursive: true });
        await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
            recursive: true,
        });
        const workbench = await execution.stage(
            await Workbench.load(source, RunnerRegistry.standard())
        );
        const mounts = new DockerMountPlan({
            workbench,
            workspaceDirectory: workspace,
            environment: {},
            runner: { executable: workbench.manifest.runner, standardInput: false },
            assets: [
                { path: workspace, access: 'read-write' },
                { path: workbench.packageDirectory, access: 'read-only' },
            ],
        });
        await mounts.verify();
        expect(mounts.arguments()).toContain(
            `${workbench.packageDirectory}:/workbench:ro`
        );
        expect(mounts.arguments()).toContain(
            `${workbench.packageDirectory}:/workspace/.workbenches/example:ro`
        );
        expect(mounts.arguments()).not.toContain(
            `${source}:/workspace/.workbenches/example:ro`
        );
    } finally {
        await execution.cleanup();
        await rm(workspace, { recursive: true, force: true });
    }
});
