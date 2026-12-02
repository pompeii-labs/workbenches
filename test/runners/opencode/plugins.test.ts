import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunnerContextStaging } from '../../../src/runners/context/stage.js';
import { DiskRunnerFiles } from '../../../src/runners/files/disk.js';
import { OpenCodeRunner } from '../../../src/runners/opencode/runner.js';
import { OpenCodeSkillStaging } from '../../../src/runners/opencode/skills.js';
import type { PreparedRuntime } from '../../../src/runtimes/contracts.js';
import type { ResolvedWorkbench } from '../../../src/types.js';
import { modelCatalogFixture } from '../../model-catalog-fixture.js';
import { fixtureConfiguration, fixtureWorkbench } from './fixture.js';

const root = await mkdtemp(join(tmpdir(), 'opencode-plugins-'));
const packageDirectory = join(root, '.workbenches', 'core');
await mkdir(join(packageDirectory, 'config', 'plugin'), { recursive: true });
await writeFile(join(packageDirectory, 'instructions.md'), '# OpenCode instructions\n');
await writeFile(join(packageDirectory, 'config', 'plugin', 'audit.ts'), 'export {}\n');
afterAll(() => rm(root, { recursive: true, force: true }));

const files = new DiskRunnerFiles();
const runner = new OpenCodeRunner({
    skills: new OpenCodeSkillStaging(files, new RunnerContextStaging(files)),
    catalog: () => modelCatalogFixture,
});

function runtime(name: string, workbench: ResolvedWorkbench): PreparedRuntime {
    return {
        name,
        nativeAuthentication: 'persistent',
        workbench,
        workspaceDirectory: '/workspace',
        environment: { PATH: '/bin' },
        workspaces: [],
        pathFor: (path) => path,
        preflight: () => Promise.reject(new Error('unused')),
        execute: () => Promise.reject(new Error('unused')),
        interact: () => Promise.resolve(0),
        launch: () => ({ exited: Promise.resolve(0) }),
        launchSession: () => ({ exited: Promise.resolve(0) }),
        launchService: () => ({
            process: { exited: Promise.resolve(0) },
            resolveUrl: async (url) => url,
        }),
        cancel: () => {},
        cleanup: async () => {},
    };
}

async function pure(name: string, workbench: ResolvedWorkbench) {
    const prepared = await runner.prepare(workbench, {});
    try {
        return prepared.build(
            runtime(name, workbench),
            'work',
            fixtureConfiguration(workbench)
        ).env.OPENCODE_PURE;
    } finally {
        await prepared.cleanup();
    }
}

describe('OpenCode external plugins', () => {
    const plain = fixtureWorkbench(packageDirectory, root);
    const withPlugins = {
        ...plain,
        runnerConfigPath: join(packageDirectory, 'config'),
    };

    test('a local run leaves out plugins the Workbench does not ship', async () => {
        expect(await pure('local', plain)).toBe('1');
    });

    test('a local run keeps the plugins a Workbench ships', async () => {
        expect(await pure('local', withPlugins)).toBeUndefined();
    });

    test('other runtimes keep their own plugins', async () => {
        expect(await pure('docker', plain)).toBeUndefined();
    });
});
