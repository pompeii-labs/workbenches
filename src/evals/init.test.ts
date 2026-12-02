import { expect, test } from 'bun:test';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SavedWorkbenchCatalog } from '../catalog/saved.js';
import { RunnerRegistry } from '../runners/registry.js';
import { Workbench } from '../workbench/workbench.js';
import { CliFixture } from './cli.fixture.js';

test('init scaffolds a local source, calibrates without edits, and refuses an existing tree without writes', async () => {
    const value = await CliFixture.create();
    const directory = join(value.packageDirectory, 'evals');
    await rm(directory, { recursive: true });
    const created = await value.run(['eval', 'init', value.packageDirectory]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain('evals/train/example/prompt.md');
    expect(created.stdout).toContain('--calibrate --yes');
    const before = await readdir(directory, { recursive: true });
    const files = await Promise.all(
        [
            'eval.yml',
            'train/example/prompt.md',
            'train/example/check',
            'train/example/reference/hello.txt',
        ].map((path) => readFile(join(directory, path), 'utf8'))
    );
    expect((await stat(join(directory, 'train/example/check'))).mode & 0o111).not.toBe(
        0
    );
    const calibrated = await value.run([
        'eval',
        'example',
        '--calibrate',
        '--yes',
        '--json',
    ]);
    expect(calibrated.code, calibrated.stderr).toBe(0);
    expect(JSON.parse(calibrated.stdout)).toMatchObject({
        calibration: [{ passed: true, reference_passed: true, fixture_passed: false }],
    });
    const again = await value.run(['eval', 'init', value.packageDirectory]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('EVAL_INIT_EXISTS');
    expect(await readdir(directory, { recursive: true })).toEqual(before);
    expect(
        await Promise.all(
            [
                'eval.yml',
                'train/example/prompt.md',
                'train/example/check',
                'train/example/reference/hello.txt',
            ].map((path) => readFile(join(directory, path), 'utf8'))
        )
    ).toEqual(files);
});

test('init supports local selectors and includes Docker image guidance only when declared', async () => {
    for (const docker of [false, true]) {
        const value = await CliFixture.create();
        await rm(join(value.packageDirectory, 'evals'), { recursive: true });
        const manifest = join(value.packageDirectory, 'workbench.yml');
        await writeFile(
            manifest,
            (await readFile(manifest, 'utf8')).replace('runner: pi', 'runner: opencode')
        );
        if (docker)
            await value.runtimes('  docker:\n    image: example.invalid/expert:1.0.0');
        const result = await value.run(['eval', 'init', `${value.root}#example`]);
        expect(result.code, result.stderr).toBe(0);
        const yaml = await readFile(
            join(value.packageDirectory, 'evals/eval.yml'),
            'utf8'
        );
        expect(yaml).toContain('trials: 3');
        expect(yaml).toContain('parallel: 1');
        expect(yaml).toContain('split: all');
        expect(yaml).toContain('# max_cost:');
        expect(yaml).toContain(`# runtime: ${docker ? 'docker' : 'local'}`);
        expect(yaml).toContain('#   model: openai/gpt-5.6-terra');
        expect(yaml.includes('image:')).toBe(docker);
        if (docker)
            expect(yaml).toContain('images.workbenches.dev/base/opencode:1.0.0');
        console.log(`${docker ? 'Docker' : 'Local-only'} generated eval.yml:\n${yaml}`);
        for (const path of [
            'train/example/prompt.md',
            'train/example/check',
            'train/example/reference/hello.txt',
        ])
            console.log(
                `${path}:\n${await readFile(join(value.packageDirectory, 'evals', path), 'utf8')}`
            );
    }
});

test('init refuses aliases and remote sources before writing', async () => {
    const value = await CliFixture.create();
    for (const source of [
        'example',
        'publisher/example',
        'https://github.com/publisher/example',
    ]) {
        const result = await value.run(['eval', 'init', source]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('EVAL_INIT_LOCAL_REQUIRED');
        expect(result.stderr).toContain('local source package');
    }
});

test('init takes precedence over a saved alias and defaults to the current local source', async () => {
    const value = await CliFixture.create();
    await new SavedWorkbenchCatalog(value.home).addLocal({
        alias: 'init',
        workbench: await Workbench.load(
            value.packageDirectory,
            RunnerRegistry.standard()
        ),
    });
    await rm(join(value.packageDirectory, 'evals'), { recursive: true });
    const result = await value.run(['eval', 'init'], 'src/cli.ts', true, value.root);
    expect(result.code, result.stderr).toBe(0);
    expect(
        await readFile(
            join(value.packageDirectory, 'evals/train/example/reference/hello.txt'),
            'utf8'
        )
    ).toBe('hello\n');
    await writeFile(join(value.packageDirectory, 'evals/eval.yml'), 'invalid: true\n');
    const exists = await value.run(
        ['eval', 'init', '.#example'],
        'src/cli.ts',
        true,
        value.root
    );
    expect(exists.stderr).toContain('EVAL_INIT_EXISTS');
    const byName = await value.run(
        ['eval', 'init', '.#eval-example'],
        'src/cli.ts',
        true,
        value.root
    );
    expect(byName.stderr).toContain('EVAL_INIT_EXISTS');
    expect(await readFile(join(value.packageDirectory, 'evals/eval.yml'), 'utf8')).toBe(
        'invalid: true\n'
    );
});
