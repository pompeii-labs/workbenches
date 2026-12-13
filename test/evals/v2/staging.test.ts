import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { YAML } from 'bun';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import { EvalV2Packages } from '../../../src/evals/core/v2/packages.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { Workbench } from '../../../src/workbench/workbench.js';

test('concurrent temporary directories share one cleanup root', async () => {
    const staging = new EvalV2Staging();
    const directories = await Promise.all([staging.directory(), staging.directory()]);
    const roots = new Set(directories.map(dirname));
    try {
        expect(roots.size).toBe(1);
        await staging.cleanup();
        for (const root of roots)
            expect(await stat(root).catch(() => undefined)).toBeUndefined();
    } finally {
        await staging.cleanup();
        for (const root of roots) await rm(root, { recursive: true, force: true });
    }
});

test('staging runs only frozen bytes and cleans its checked package', async () => {
    const fixture = await CliFixture.create();
    const workbench = await Workbench.load(
        fixture.packageDirectory,
        RunnerRegistry.standard()
    );
    const original = await readFile(workbench.instructionsPath);
    const staging = new EvalV2Staging();
    let directory: string | undefined;
    try {
        const frozen = await staging.freeze(workbench);
        const packages = new EvalV2Packages(frozen, YAML.stringify, YAML.parse);
        await writeFile(workbench.instructionsPath, 'Changed after freezing');
        const staged = await staging.materialize(packages.self);
        directory = staged.packageDirectory;
        expect(await readFile(staged.instructionsPath)).toEqual(original);
        expect(
            await stat(join(directory, 'evals')).catch(() => undefined)
        ).toBeUndefined();
    } finally {
        await staging.cleanup();
    }
    expect(directory).toBeDefined();
    if (directory) expect(await stat(directory).catch(() => undefined)).toBeUndefined();
});

test('freeze takes its manifest from the frozen file bytes, not an earlier load', async () => {
    const fixture = await CliFixture.create();
    const workbench = await Workbench.load(
        fixture.packageDirectory,
        RunnerRegistry.standard()
    );
    await writeFile(
        workbench.manifestPath,
        YAML.stringify({ ...workbench.manifest, version: '1.1.0' })
    );
    const frozen = await new EvalV2Staging().freeze(workbench);
    expect(workbench.manifest.version).toBe('1.0.0');
    expect(frozen.manifest.version).toBe('1.1.0');
});

test('freeze refuses unsafe entries and protected package paths before copying them', async () => {
    const fixture = await CliFixture.create();
    const workbench = await Workbench.load(
        fixture.packageDirectory,
        RunnerRegistry.standard()
    );
    await symlink('instructions.md', join(fixture.packageDirectory, 'linked'));
    await expect(new EvalV2Staging().freeze(workbench)).rejects.toThrow(
        'regular files and directories'
    );
    const other = await CliFixture.create();
    const protectedWorkbench = await Workbench.load(
        other.packageDirectory,
        RunnerRegistry.standard()
    );
    await mkdir(join(other.packageDirectory, '.ssh'));
    await expect(new EvalV2Staging().freeze(protectedWorkbench)).rejects.toThrow(
        'Protected files cannot enter an eval snapshot'
    );
});
