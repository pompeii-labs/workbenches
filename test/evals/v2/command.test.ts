import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CliFixture } from '../../../src/evals/cli.fixture.js';

async function fixture(config: string) {
    const cli = await CliFixture.create();
    const evals = join(cli.packageDirectory, 'evals');
    await rm(evals, { recursive: true });
    await mkdir(join(evals, 'cases/example'), { recursive: true });
    await mkdir(join(cli.root, 'tmp'));
    await writeFile(join(evals, 'eval.yml'), config);
    await writeFile(
        join(evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: "exit 1"}]\n'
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

test('dry-run prints four fully resolved setups without spending', async () => {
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
    const result = await f.run([
        '--trials',
        '2',
        '--parallel',
        '3',
        '--max-cost',
        '4',
        '--dry-run',
        '--no-json',
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    for (const line of [
        '1 case, 4 setups, 2 attempts each',
        '8 agent runs, 0 judge sessions',
        'local, 3 at a time, stops starting work at $4',
        /next +this Workbench\n/,
        /alternate +this Workbench with instructions variants\/alternate\.md\n/,
        /candidate +\.\/candidates\/other\n/,
        /plain +plain model \(baseline\)\n +pi, openai\/gpt-5\.6-terra through openai\n/,
    ])
        expect(result.stdout).toMatch(line);
    await f.clean();
    const selected = await f.run([
        '--setup',
        'next',
        '--setup=alternate',
        '--dry-run',
        '--no-json',
    ]);
    expect(selected.stdout).toContain('3 setups');
    expect(selected.stdout).not.toContain('./candidates/other');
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

test('the retired spec 1 options are refused as unknown', async () => {
    const f = await fixture('spec: 2\nsetups: {next: {workbench: self}}\n');
    for (const args of [
        ['--vs', 'openai/gpt-5.6-terra'],
        ['--no-compare'],
        ['--split', 'all'],
    ]) {
        const result = await f.run(args);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(`Unknown eval option: ${args[0]}`);
    }
    await f.clean();
});

test('a spec 1 eval is refused with where to find the new format, and the package still loads', async () => {
    const f = await fixture('spec: 1\n');
    const result = await f.run([]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('uses spec: 1, which was removed in 1.13.0');
    expect(result.stderr).toContain('EVALS.md');
    const valid = await f.cli.run(['validate', 'example']);
    expect(valid.code, valid.stderr).toBe(0);
    await f.clean();
});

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
    const bound = await f.run(['--env', 'EXAMPLE_SETTING=placeholder', '--dry-run']);
    expect(bound.code).toBe(0);
    expect(bound.stderr).not.toContain('placeholder');
    const bindings = join(f.cli.root, 'bindings');
    await writeFile(bindings, 'EXAMPLE_SETTING=placeholder\n');
    const fromFile = await f.run(['--env-file', bindings, '--dry-run']);
    expect(fromFile.code).toBe(0);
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
    const all = await f.run(['--dry-run', '--no-json']);
    expect(all.stdout).toContain(
        '6 agent runs, 3 judge sessions with openai/gpt-5.6-terra through openai'
    );
    expect(all.stdout).toContain('No baseline');
    const selected = await f.run([
        '--case=example',
        '--trials=1',
        '--dry-run',
        '--no-json',
    ]);
    expect(selected.stdout).toContain('Cases: example');
    expect(selected.stdout).toContain('1 agent run, 0 judge sessions');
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
        'prompt: Task\nworkspace: {fixture: empty}\nchecks: [{id: correct, run: "exit 1"}]\n'
    );
    const result = await f.run(['--dry-run', '--no-json']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('with runner config variants/native');
    await f.clean();
});

test('spec 2 calibration keeps unresolved judge checks ungraded and retains both sessions', async () => {
    const f = await fixture(
        'spec: 2\nsetups: {next: {workbench: self}}\njudge: {model: openai/gpt-5.6-terra}\n'
    );
    await writeFile(
        join(f.evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: "exit 1"}, {id: clear, judge: Clear}]\n'
    );
    const result = await f.run(['--calibrate']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
        spec: 2,
        passed: false,
        calibration: [
            {
                case: 'example',
                files: 'starting',
                status: 'grading problem',
                judge: [],
                grade: {
                    passed: null,
                    answers: [
                        { id: 'correct', pass: false },
                        {
                            id: 'clear',
                            pass: null,
                            reason: 'No valid answer for this check.',
                        },
                    ],
                    judging: {
                        cost: 0.02,
                        input: 200,
                        output: 40,
                        sessions: [
                            { cost: 0.01, records: expect.any(String) },
                            { cost: 0.01, records: expect.any(String) },
                        ],
                    },
                },
            },
        ],
    });
    expect(result.stderr).not.toContain('EVAL_VERSION_UNSUPPORTED');
    const human = await f.cli.run(
        ['eval', 'example', '--yes', '--calibrate'],
        'src/cli.ts',
        true,
        resolve('.'),
        { TMPDIR: join(f.cli.root, 'tmp') }
    );
    expect(human.code).toBe(1);
    expect(human.stdout).toContain(
        "clear: can't tell, No valid answer for this check."
    );
    expect(human.stdout).not.toContain('not tried here');
    expect(await readdir(join(f.cli.root, 'tmp'))).toEqual([]);
    expect((await readFile(f.marker, 'utf8')).trim().split('\n')).toHaveLength(4);
    expect((await stat(join(f.cli.home, 'evals'))).isDirectory()).toBe(true);
});

test('case proving reports two refusals and all grading problems before running', async () => {
    const f = await fixture(
        'spec: 2\nparallel: 2\nsetups: {next: {workbench: self}}\n'
    );
    await writeFile(
        join(f.evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: "echo first; exit 0"}]\n'
    );
    await mkdir(join(f.evals, 'cases/second'));
    await writeFile(
        join(f.evals, 'cases/second/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: "echo second; exit 0"}]\n'
    );
    const refused = await f.run([]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
        'example\n  starting  refused, passes every script check and must fail at least one'
    );
    expect(refused.stderr).toContain('second\n  starting  refused');
    expect(refused.stderr).not.toContain('EVAL_VERSION_UNSUPPORTED');
    const calibration = await f.run(['--calibrate']);
    expect(calibration.code).toBe(1);
    expect(JSON.parse(calibration.stdout)).toMatchObject({
        passed: false,
        calibration: [
            { case: 'example', status: 'refused' },
            { case: 'second', status: 'refused' },
        ],
    });
    await writeFile(
        join(f.evals, 'cases/second/case.yml'),
        'prompt: Task\nchecks: [{id: missing, run: "echo no such tool; exit 127"}, {run: "exit 0"}]\n'
    );
    const broken = await f.cli.run(['eval', 'example', '--yes', '--calibrate']);
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain(
        'missing: command ended with exit 127\n    | no such tool'
    );
    expect(broken.stdout).toContain('RESULT is missing');
    await f.clean();
});

test('interrupting spec 2 proving exits 130 and removes every temporary folder', async () => {
    const f = await fixture('spec: 2\nsetups: {next: {workbench: self}}\n');
    await writeFile(
        join(f.evals, 'cases/example/case.yml'),
        'prompt: Task\nchecks: [{id: correct, run: \'kill -INT "$PPID"; sleep 20\'}]\n'
    );
    const result = await f.run(['--calibrate']);
    expect(result.code).toBe(130);
    expect(result.stdout).toBe('');
    await f.clean();
});
