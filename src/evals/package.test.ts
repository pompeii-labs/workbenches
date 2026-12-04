import { afterEach, expect, test } from 'bun:test';
import {
    chmod,
    cp,
    mkdir,
    mkdtemp,
    readFile,
    rename,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { modelCatalogFixture } from '../../test/model-catalog-fixture.js';
import { WorkbenchPackage } from '../catalog/package.js';
import { RunnerRegistry } from '../runners/registry.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalFormat } from './format.js';
import { EvalLeakLint } from './leaks.js';
import { EvalPackage } from './package.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

test('freezes published package bytes including evals and derives a stripped independent plain arm', async () => {
    const workbench = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    const packages = new EvalPackage(workbench);
    try {
        await packages.freeze();
        expect(packages.digest).toBe(
            WorkbenchPackage.digest(
                (await new WorkbenchPackage(workbench).files()).filter(
                    (file) => !file.path.startsWith('evals/')
                )
            )
        );
        const files = await new WorkbenchPackage(workbench).files();
        for (const file of files.filter((entry) => entry.path.startsWith('evals/'))) {
            expect(
                new Uint8Array(
                    await readFile(
                        join(packages.arm('workbench').packageDirectory, file.path)
                    )
                )
            ).toEqual(new Uint8Array(file.bytes));
            expect(
                Boolean(
                    (
                        await stat(
                            join(packages.arm('workbench').packageDirectory, file.path)
                        )
                    ).mode & 0o111
                )
            ).toBe(file.executable);
        }
        expect(await readFile(packages.arm('plain').instructionsPath, 'utf8')).toBe('');
        expect(packages.arm('plain').manifest.model).toEqual(workbench.manifest.model);
        expect(packages.arm('plain').manifest.runtimes).toEqual(
            workbench.manifest.runtimes
        );
        expect(await readFile(workbench.instructionsPath, 'utf8')).not.toBe('');
    } finally {
        await packages.cleanup();
    }
});

test('eval pins agree across copies and change with bytes, paths, or executable bits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-eval-digests-'));
    roots.push(root);
    const copies = [
        join(root, 'first/.workbenches/example'),
        join(root, 'second/.workbenches/example'),
    ];
    for (const directory of copies) {
        await cp(resolve('test/fixtures/evals/.workbenches/example'), directory, {
            recursive: true,
        });
        await writeFile(join(directory, 'evals/pin.txt'), 'first', { mode: 0o644 });
    }
    const pin = async (directory: string) => {
        const packages = new EvalPackage(
            await Workbench.load(directory, RunnerRegistry.standard())
        );
        try {
            await packages.freeze();
            return { package: packages.digest, evals: packages.evalsDigest };
        } finally {
            await packages.cleanup();
        }
    };
    const first = await pin(copies[0] ?? '');
    const secondDirectory = copies[1] ?? '';
    expect(await pin(secondDirectory)).toEqual(first);
    const path = join(secondDirectory, 'evals/pin.txt');
    await writeFile(path, 'other');
    const bytes = await pin(secondDirectory);
    expect(bytes.package).toBe(first.package);
    expect(bytes.evals).not.toBe(first.evals);
    await chmod(path, 0o755);
    const executable = await pin(secondDirectory);
    expect(executable.package).toBe(first.package);
    expect(executable.evals).not.toBe(bytes.evals);
    await rename(path, join(secondDirectory, 'evals/renamed.txt'));
    expect((await pin(secondDirectory)).evals).not.toBe(executable.evals);
});

test('pins published and locally built Workbench images independently from plain execution', async () => {
    const loaded = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        RunnerRegistry.standard()
    );
    const source = {
        ...loaded,
        manifest: {
            ...loaded.manifest,
            runtimes: { docker: { image: 'example.invalid/expert:1.0.0' } },
        },
    };
    for (const image of [
        `sha256:${'a'.repeat(64)}`,
        `example.invalid/expert@sha256:${'b'.repeat(64)}`,
    ]) {
        const packages = new EvalPackage(source);
        try {
            await packages.freeze();
            packages.pinImage(image);
            expect(selectedRuntime(packages.arm('workbench')).image).toBe(image);
            expect(selectedRuntime(packages.arm('plain')).image).toBe(
                'images.workbenches.dev/base/pi:1.0.0'
            );
            expect(
                selectedRuntime(packages.judge(source.manifest.model.id)).image
            ).toBe(image);
            const plainManifest = await readFile(
                packages.arm('plain').manifestPath,
                'utf8'
            );
            expect(plainManifest).toContain('images.workbenches.dev/base/pi:1.0.0');
            expect(plainManifest).not.toContain('example.invalid/expert');
        } finally {
            await packages.cleanup();
        }
    }
});

test('leak lint rejects a wrapped prompt sentence and any holdout name outside evals', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-leaks-'));
    roots.push(root);
    const source = join(root, '.workbenches', 'example');
    await mkdir(dirname(source), { recursive: true });
    await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
        recursive: true,
    });
    const definition = await new EvalFormat().load(source);
    if (!definition) throw new Error('Missing eval fixture');
    const lint = new EvalLeakLint(source);
    await lint.check(definition);
    await writeFile(
        join(source, 'extra.md'),
        'Create greeting.txt containing exactly Hello\nfollowed by a newline.'
    );
    await expect(lint.check(definition)).rejects.toMatchObject({
        code: 'EVAL_LEAK_DETECTED',
    });
    await writeFile(join(source, 'extra.md'), 'Remember fix-total');
    await expect(lint.check(definition)).rejects.toMatchObject({
        code: 'EVAL_LEAK_DETECTED',
    });
});

test('judge and plain native model connections are isolated independently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-model-views-'));
    roots.push(root);
    const source = join(root, '.workbenches', 'example');
    await mkdir(source, { recursive: true });
    await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
        recursive: true,
    });
    const native = join(source, 'native');
    await mkdir(native);
    await writeFile(
        join(native, 'models.json'),
        JSON.stringify({
            providers: {
                openai: {
                    baseUrl: 'https://example.invalid',
                    models: [{ id: 'actor-native' }, { id: 'gpt-5.6-terra' }],
                },
            },
        })
    );
    const loaded = await Workbench.load(source, RunnerRegistry.standard());
    const packages = new EvalPackage({
        ...loaded,
        runnerConfigPath: native,
        manifest: {
            ...loaded.manifest,
            runner_config: 'native',
            model: {
                id: 'custom/actor',
                routes: [{ provider: 'openai', model: 'actor-native' }],
            },
        },
    });
    try {
        await packages.freeze();
        await packages.preparePlain(modelCatalogFixture, {
            provider: 'openai',
            model: 'actor-native',
            connection: 'openai',
        });
        await packages.prepareJudge(modelCatalogFixture, 'openai/gpt-5.6-terra', {
            provider: 'openai',
            model: 'gpt-5.6-terra',
            connection: 'openai',
        });
        await packages.preparePlain(
            modelCatalogFixture,
            {
                provider: 'openai',
                model: 'gpt-5.6-terra',
                connection: 'openai',
            },
            'openai/gpt-5.6-terra'
        );
        const plain = packages.arm('plain').runnerConfigPath;
        const judge = packages.judge('openai/gpt-5.6-terra').runnerConfigPath;
        if (!plain || !judge) throw new Error('Missing native model views');
        const actorData = await readFile(join(plain, 'models.json'), 'utf8');
        const judgeData = await readFile(join(judge, 'models.json'), 'utf8');
        expect(actorData).toContain('actor-native');
        expect(actorData).not.toContain('gpt-5.6-terra');
        expect(judgeData).toContain('gpt-5.6-terra');
        expect(judgeData).not.toContain('actor-native');
        const comparison = packages.arm('plain', undefined, 'openai/gpt-5.6-terra');
        if (!comparison.runnerConfigPath)
            throw new Error('Missing comparison model view');
        const comparisonData = await readFile(
            join(comparison.runnerConfigPath, 'models.json'),
            'utf8'
        );
        expect(comparison.manifest.model.id).toBe('openai/gpt-5.6-terra');
        expect(comparisonData).toContain('gpt-5.6-terra');
        expect(comparisonData).not.toContain('actor-native');
        expect(comparison.runnerConfigPath).not.toBe(plain);
        expect(comparison.runnerConfigPath).not.toBe(judge);
    } finally {
        await packages.cleanup();
    }
});
