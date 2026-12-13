import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CliFixture } from '../../src/evals/cli.fixture.js';

async function fixture(config: string) {
    const cli = await CliFixture.create();
    const evals = join(cli.packageDirectory, 'evals');
    await rm(evals, { recursive: true });
    await mkdir(join(evals, 'cases/example'), { recursive: true });
    await mkdir(join(cli.root, 'tmp'));
    await writeFile(join(evals, 'eval.yml'), config);
    await writeFile(
        join(evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{run: bun test}]\n'
    );
    const marker = await cli.watchTrials();
    return {
        cli,
        evals,
        marker,
        run: (args: string[], inherited = true) =>
            cli.run(
                ['eval', 'example', '--yes', '--json', ...args],
                'src/cli.ts',
                inherited,
                resolve('.'),
                { TMPDIR: join(cli.root, 'tmp') }
            ),
        clean: async () => {
            expect(await readdir(join(cli.root, 'tmp'))).toEqual([]);
            expect(await readFile(marker, 'utf8').catch(() => '')).toBe('');
            expect(
                await stat(join(cli.home, 'evals')).catch(() => undefined)
            ).toBeUndefined();
        },
    };
}

test('the command prints four fully resolved setups and stops without spending', async () => {
    const f = await fixture(`spec: 2
setups:
  next: {workbench: self}
  alternate: {workbench: self, instructions: variants/alternate.md}
  candidate: {workbench: ./candidates/other}
  plain: {runner: pi, model: openai/gpt-5.6-terra}
baseline: plain
`);
    await mkdir(join(f.evals, 'variants'));
    await writeFile(join(f.evals, 'variants/alternate.md'), 'Alternative instructions');
    const candidate = join(f.evals, 'candidates/other');
    await mkdir(candidate, { recursive: true });
    for (const name of ['workbench.yml', 'instructions.md'])
        await cp(join(f.cli.packageDirectory, name), join(candidate, name));
    const result = await f.run(['--trials', '2', '--parallel', '3', '--max-cost', '4']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    expect(result.stderr).toContain('Setup next: evaluated Workbench, frozen self');
    expect(result.stderr).toContain('Setup alternate:');
    expect(result.stderr).toContain('swaps: instructions=variants/alternate.md');
    expect(result.stderr).toContain('Setup candidate: candidate Workbench');
    expect(result.stderr).toContain('Setup plain: plain model, no Workbench expertise');
    expect(result.stderr).toContain(
        'runner: pi; model: openai/gpt-5.6-terra; route: openai'
    );
    expect(result.stderr).toContain('Baseline: plain');
    expect(result.stderr).toContain('Attempts per setup: 2; total agent runs: 8');
    expect(result.stderr).toContain('Judge sessions: 0; parallelism: 3; cap: $4');
    await f.clean();
    const selected = await f.run(['--setup', 'next', '--setup=alternate']);
    expect(selected.stderr).toContain('Setup next:');
    expect(selected.stderr).toContain('Setup alternate:');
    expect(selected.stderr).toContain('Setup plain:');
    expect(selected.stderr).not.toContain('Setup candidate:');
    await f.clean();
});

test('the command reports several broken setups together and removes all temporary packages', async () => {
    const f = await fixture(`spec: 2
setups:
  first: {workbench: self}
  second: {workbench: self}
  group: {workbench: self, team: [{workbench: self}]}
`);
    const manifest = join(f.cli.packageDirectory, 'workbench.yml');
    await writeFile(
        manifest,
        `${await readFile(manifest, 'utf8')}\nenv:\n  EXAMPLE_SETTING: {required: true}\n`
    );
    const result = await f.run([], false);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('EVAL_SETUP_PREFLIGHT_FAILED');
    expect(result.stderr).toContain('first:');
    expect(result.stderr).toContain('second:');
    expect(result.stderr).toContain(
        "group: EVAL_TEAMS_UNSUPPORTED: teams aren't supported yet"
    );
    expect(result.stderr).not.toContain('Eval plan');
    await f.clean();
});

for (const args of [
    ['--vs', 'openai/gpt-5.6-terra'],
    ['--no-compare'],
    ['--split', 'all'],
    ['--calibrate'],
]) {
    test(`spec 2 refuses ${args[0]} with an actionable message`, async () => {
        const f = await fixture('spec: 2\nsetups: {next: {workbench: self}}\n');
        const result = await f.run(args);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('EVAL_OPTIONS_INVALID');
        expect(result.stderr).toContain(`${args[0]} is spec 1 only`);
        if (args[0] !== '--calibrate') expect(result.stderr).toContain('--setup');
        await f.clean();
    });
}

test('spec 2 checks required environment bindings, including explicit overrides', async () => {
    const f = await fixture(
        'spec: 2\nsetups:\n  next: {workbench: self}\n  plain: {runner: pi, model: openai/gpt-5.6-terra}\n'
    );
    const path = join(f.cli.packageDirectory, 'workbench.yml');
    await writeFile(
        path,
        `${await readFile(path, 'utf8')}\nenv:\n  EXAMPLE_SETTING: {required: true}\n`
    );
    const missing = await f.run([]);
    expect(missing.stderr).toContain('next:');
    expect(missing.stderr).toContain(
        'Missing required environment variable: EXAMPLE_SETTING'
    );
    const bound = await f.run(['--env', 'EXAMPLE_SETTING=placeholder']);
    expect(bound.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    expect(bound.stderr).not.toContain('placeholder');
    const bindings = join(f.cli.root, 'bindings');
    await writeFile(bindings, 'EXAMPLE_SETTING=placeholder\n');
    const fromFile = await f.run(['--env-file', bindings]);
    expect(fromFile.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    const unknown = await f.run(['--env', 'UNDECLARED_SETTING=placeholder']);
    expect(unknown.stderr).toContain(
        'Environment override is not supported by any selected setup: UNDECLARED_SETTING'
    );
    await f.clean();
});

test('a swapped model cannot escape locked routes', async () => {
    const f = await fixture(
        'spec: 2\nsetups: {next: {workbench: self, model: anthropic/claude-sonnet-4.6}}\n'
    );
    const path = join(f.cli.packageDirectory, 'workbench.yml');
    await writeFile(
        path,
        (await readFile(path, 'utf8')).replace(
            '  id: openai/gpt-5.6-terra',
            '  id: openai/gpt-5.6-terra\n  routes: [{provider: openai}]'
        )
    );
    const result = await f.run([]);
    expect(result.stderr).toContain(
        'Provider openai does not serve model anthropic/claude-sonnet-4.6'
    );
    expect(result.stderr).not.toContain('Eval plan');
    await f.clean();
});

test('case selection controls judge preflight, counts, and validation of overrides', async () => {
    const f = await fixture(
        'spec: 2\nsetups: {next: {workbench: self}}\njudge: {model: openai/gpt-5.6-terra}\n'
    );
    await mkdir(join(f.evals, 'cases/judged'));
    await writeFile(
        join(f.evals, 'cases/judged/case.yml'),
        'prompt: Task\nchecks: [{id: correct, judge: Correct}]\n'
    );
    const all = await f.run([]);
    expect(all.stderr).toContain('Judge sessions: 3 (openai/gpt-5.6-terra via openai)');
    expect(all.stderr).toContain('total agent runs: 6');
    const selected = await f.run(['--case=example', '--trials=1']);
    expect(selected.stderr).toContain('Cases: example');
    expect(selected.stderr).toContain('Judge sessions: 0');
    expect(selected.stderr).toContain('total agent runs: 1');
    const missing = await f.run(['--case', 'missing']);
    expect(missing.stderr).toContain('Unknown case: missing');
    for (const args of [
        ['--trials', '0'],
        ['--parallel', 'NaN'],
        ['--max-cost', '-1'],
    ]) {
        const invalid = await f.run(args);
        expect(invalid.stderr).toContain('EVAL_OPTIONS_INVALID');
        expect(invalid.stderr).not.toContain('Eval plan');
    }
    await f.clean();
});

test('invalid swapped packages and plain images fail before confirmation', async () => {
    const f = await fixture(`spec: 2
setups:
  bad-config: {workbench: self, runner_config: variants/native.json}
  bad-image: {runner: pi, model: openai/gpt-5.6-terra, image: "images.workbenches.dev/base/pi:1.0.0"}
`);
    await mkdir(join(f.evals, 'variants'));
    await writeFile(join(f.evals, 'variants/native.json'), '{}');
    const result = await f.run([]);
    expect(result.stderr).toContain('bad-config:');
    expect(result.stderr).toContain('runner_config must be a directory');
    expect(result.stderr).toContain('bad-image: EVAL_PLAIN_IMAGE_UNSUPPORTED');
    expect(result.stderr).not.toContain('Eval plan');
    await f.clean();
});

test('unauthenticated setup and judge routes are reported without starting sessions', async () => {
    const f = await fixture(
        'spec: 2\nsetups: {next: {workbench: self}}\njudge: {model: openai/gpt-5.6-terra}\n'
    );
    await writeFile(
        join(f.evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, judge: Correct}]\n'
    );
    await writeFile(join(f.cli.root, 'bin', f.cli.runner), '#!/bin/sh\nexit 1\n', {
        mode: 0o700,
    });
    const result = await f.run([], false);
    expect(result.stderr).toContain('next:');
    expect(result.stderr).toContain('judge:');
    expect(result.stderr).not.toContain('Eval plan');
    await f.clean();
});

test('frozen definitions and swaps retain empty fixture and configuration folders', async () => {
    const f = await fixture(
        'spec: 2\nsetups: {next: {workbench: self, runner_config: variants/native}}\n'
    );
    await mkdir(join(f.evals, 'variants/native'), { recursive: true });
    await mkdir(join(f.evals, 'fixtures/empty'), { recursive: true });
    await writeFile(
        join(f.evals, 'cases/example/case.yml'),
        'prompt: Task\nworkspace: {fixture: empty}\nchecks: [{run: bun test}]\n'
    );
    const result = await f.run([]);
    expect(result.stderr).toContain('EVAL_VERSION_UNSUPPORTED');
    expect(result.stderr).toContain('swaps: runner_config=variants/native');
    await f.clean();
});
