import { expect, test } from 'bun:test';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SavedWorkbenchCatalog } from '../../../src/catalog/saved.js';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import { Workbench } from '../../../src/workbench/workbench.js';

test('init scaffolds spec 2, validates without edits, and refuses an existing tree without writes', async () => {
    const value = await CliFixture.create();
    const directory = join(value.packageDirectory, 'evals');
    await rm(directory, { recursive: true });
    const created = await value.run(['eval', 'init', value.packageDirectory]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain('evals/cases/example/case.yml');
    expect(created.stdout).not.toContain('--calibrate');
    const before = await readdir(directory, { recursive: true });
    const files = await Promise.all(
        ['eval.yml', 'cases/example/case.yml'].map((path) =>
            readFile(join(directory, path), 'utf8')
        )
    );
    const validated = await value.run(['validate', value.packageDirectory]);
    expect(validated.code, validated.stderr).toBe(0);
    const again = await value.run(['eval', 'init', value.packageDirectory]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('EVAL_INIT_EXISTS');
    expect(await readdir(directory, { recursive: true })).toEqual(before);
    expect(
        await Promise.all(
            ['eval.yml', 'cases/example/case.yml'].map((path) =>
                readFile(join(directory, path), 'utf8')
            )
        )
    ).toEqual(files);
});

test('init supports local selectors and leaves comparison setups implicit for either runtime', async () => {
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
        expect(yaml).toContain('spec: 2');
        expect(yaml).toContain('# trials: 3');
        expect(yaml).toContain('# setups:');
        expect(yaml).toContain('# max_cost:');
        expect(yaml).toContain('#   model: openai/gpt-5.6-terra');
        expect(yaml).not.toContain('\nsetups:');
        const validated = await value.run(['validate', value.packageDirectory]);
        expect(validated.code, validated.stderr).toBe(0);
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
            join(value.packageDirectory, 'evals/cases/example/case.yml'),
            'utf8'
        )
    ).toContain('prompt: Create hello.txt');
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
