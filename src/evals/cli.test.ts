import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { quote } from '../runtimes/staging/shell.js';
import { CliFixture } from './cli.fixture.js';

test('plan refuses an uncovered judge connection before any trial starts', async () => {
    const value = await CliFixture.create();
    const marker = await value.watchTrials();
    await writeFile(
        join(value.packageDirectory, 'evals/eval.yml'),
        'spec: 1\njudge:\n  model: anthropic/claude-sonnet-4-5\n'
    );
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'write-summary',
        '--yes',
        '--trials',
        '1',
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('EVAL_JUDGE_ROUTE_UNAVAILABLE');
    expect(result.stderr).toContain('anthropic/claude-sonnet-4-5');
    expect(result.stderr).toContain('anthropic');
    expect(result.stderr).toContain(value.runner);
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
});

test('plan resolves a runnable judge on the same native runner and runtime before grading', async () => {
    const value = await CliFixture.create();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'write-summary',
        '--no-compare',
        '--trials',
        '1',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({
        pin: {
            runner: value.runner,
            runtime: 'local',
            judge_route: { model: 'openai/gpt-5.6-terra', provider: 'openai' },
        },
        trials: [{ passed: true, judge_cost: 0.01 }],
    });
    expect(result.stderr).toContain('Judge: openai/gpt-5.6-terra via openai');
});

test('unknown-model plain arm retains only connectivity and fails the plan when isolation is unsupported', async () => {
    const value = await CliFixture.create();
    await value.unknownModel();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({
        pin: {
            model: 'custom/example',
            plain_models: [
                { model: 'custom/example', runner_config: 'model-connection-only' },
            ],
        },
        trials: [{ passed: true }, { passed: true }],
    });
    const manifestPath = join(value.packageDirectory, 'workbench.yml');
    await writeFile(
        manifestPath,
        (await readFile(manifestPath, 'utf8')).replace(
            'custom/example',
            'openai/gpt-5.6-terra'
        )
    );
    const known = await value.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--yes',
        '--json',
    ]);
    expect(known.code, known.stdout + known.stderr).toBe(0);
    expect(JSON.parse(known.stdout)).toMatchObject({
        pin: { plain_models: [{ runner_config: 'model-connection-only' }] },
    });
    const unsupported = await CliFixture.create();
    const marker = await unsupported.watchTrials();
    await unsupported.unknownModel(true);
    const failed = await unsupported.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--yes',
    ]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('EVAL_PLAIN_CONFIG_UNSUPPORTED');
    expect(failed.stderr).toContain('custom/example');
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
});

test('CLI calibration JSON records spec and trial defaults without agent runs', async () => {
    const value = await CliFixture.create();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--calibrate',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        pin: { spec: 1, route: 'not-used', billing: 'none' },
        plan: { trials: 3, calibrate: true },
        calibration: [{ passed: true }],
    });
});

test('CLI calibration runs only checks, passes good references, and rejects two bad calibration shapes', async () => {
    const value = await CliFixture.create();
    const args = [
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--calibrate',
        '--yes',
        '--json',
    ];
    const good = await value.run(args);
    expect(good.stderr).toContain('Reference and fixture checks');
    expect(good.stderr).not.toContain('arms workbench');
    expect(good.stderr).not.toContain('trials per case');
    expect(good.stderr).not.toContain('expertise only');
    expect(good.stderr.split('\n').every((line) => Bun.stringWidth(line) <= 100)).toBe(
        true
    );
    console.log(good.stderr);
    expect(good.code, good.stdout + good.stderr).toBe(0);
    const document: unknown = JSON.parse(good.stdout);
    expect(document).toMatchObject({
        calibration: [
            {
                case: 'add-greeting',
                passed: true,
                reference_passed: true,
                fixture_passed: false,
            },
        ],
    });
    await writeFile(
        join(value.packageDirectory, 'evals/train/add-greeting/reference/greeting.txt'),
        'Wrong\n'
    );
    expect((await value.run(args)).code).toBe(1);
    await writeFile(
        join(value.packageDirectory, 'evals/train/add-greeting/reference/greeting.txt'),
        'Hello\n'
    );
    await writeFile(
        join(value.packageDirectory, 'evals/fixtures/empty/greeting.txt'),
        'Hello\n'
    );
    expect((await value.run(args)).code).toBe(1);
});

test('calibrates the complete local example with a judge supplied through injection', async () => {
    const value = await CliFixture.create();
    const result = await value.run(
        [value.packageDirectory, value.home],
        'test/fixtures/evals/calibrate.ts'
    );
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({
        judge_calls: 1,
        calibration: [
            { case: 'add-greeting', passed: true },
            { case: 'write-summary', passed: true, reference_judge_score: 0.9 },
            { case: 'fix-total', passed: true },
        ],
    });
    console.log(result.stdout);
});

test('judge diffs use the immutable starting fixture even after the agent removes Git metadata', async () => {
    const value = await CliFixture.create();
    const result = await value.run(
        [value.packageDirectory],
        'test/fixtures/evals/diff.ts'
    );
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toEqual({
        immutable_baseline: true,
        engine_identity: true,
        deleted_file: true,
        added_file: true,
        ignored_file: true,
    });
});

test('trial records a truncated diff before calling the injected judge', async () => {
    const value = await CliFixture.create();
    const result = await value.run(
        [value.packageDirectory, value.home],
        'test/fixtures/evals/judgediff.ts'
    );
    expect(result.code).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({ passed: true, judge_diff_truncated: true });
});

test('judge bridge uses native recovery, keeps late usage, leaves subscription cost unknown, and retries truncation once', async () => {
    const value = await CliFixture.create();
    const recovered = await value.run(
        [value.packageDirectory, value.home],
        'test/fixtures/evals/judge.ts'
    );
    expect(recovered.code).toBe(0);
    const successful: unknown = JSON.parse(recovered.stdout);
    expect(successful).toMatchObject({
        calls: 1,
        result: {
            inputTokens: 150,
            outputTokens: 20,
            verdicts: [{ id: 'clarity', score: 0.9, required: false }],
        },
    });
    expect(reportedCost(successful)).toBeCloseTo(0.033, 12);
    const subscription = await value.run(
        [value.packageDirectory, value.home, 'subscription'],
        'test/fixtures/evals/judge.ts'
    );
    expect(subscription.code).toBe(0);
    expect(JSON.parse(subscription.stdout)).toMatchObject({ result: { cost: null } });
    const truncated = await value.run(
        [value.packageDirectory, value.home, 'truncated'],
        'test/fixtures/evals/judge.ts'
    );
    expect(truncated.code).toBe(1);
    const failed: unknown = JSON.parse(truncated.stdout);
    expect(failed).toMatchObject({
        code: 'EVAL_JUDGE_FAILED',
        calls: 2,
        inputTokens: 300,
        outputTokens: 40,
    });
    expect(reportedCost(failed)).toBeCloseTo(0.066, 12);
    const cleanup = await value.run(
        [value.packageDirectory, value.home, 'cleanup-failure'],
        'test/fixtures/evals/judge.ts'
    );
    expect(cleanup.code).toBe(1);
    const cleanupFailure: unknown = JSON.parse(cleanup.stdout);
    expect(cleanupFailure).toMatchObject({
        code: 'EVAL_JUDGE_FAILED',
        calls: 1,
        inputTokens: 150,
        outputTokens: 20,
    });
    expect(reportedCost(cleanupFailure)).toBeCloseTo(0.033, 12);
});

function reportedCost(value: unknown): number {
    if (typeof value !== 'object' || value === null)
        throw new Error('Missing judge reply');
    const data = 'result' in value ? value.result : value;
    if (
        typeof data !== 'object' ||
        data === null ||
        !('cost' in data) ||
        typeof data.cost !== 'number'
    )
        throw new Error('Missing judge cost');
    return data.cost;
}

test('CLI emits a terminal report and one pinned stored JSON document using fake runs', async () => {
    const value = await CliFixture.create();
    const base = [
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--yes',
    ];
    const human = await value.run(base);
    expect(human.code, human.stdout + human.stderr).toBe(0);
    expect(human.stdout).toMatch(/Workbench\s+100% {2}1\/1/);
    expect(human.stdout).toMatch(/openai\/gpt-5.6-terra\s+100% {2}1\/1/);
    expect(human.stdout).toContain('Not significant.');
    expect(human.stdout).toContain('Local expertise-only comparison');
    expect(human.stderr).toContain('Total agent runs: 2');
    const machine = await value.run([...base, '--json']);
    expect(machine.code).toBe(0);
    const document: unknown = JSON.parse(machine.stdout);
    expect(document).not.toHaveProperty('pin.plain_permission_rules');
    expect(document).not.toHaveProperty('trials.0.permission_rejections');
    expect(document).not.toHaveProperty('trials.1.permission_rejections');
    expect(document).toMatchObject({
        plan: { comparison_scope: 'expertise-only' },
        pin: {
            spec: 1,
            runner: value.runner,
            runner_version: '0.84.3',
            model: 'openai/gpt-5.6-terra',
            route: 'openai',
            runtime: 'local',
        },
        trials: [
            { passed: true, score: 1 },
            { passed: true, score: 1 },
        ],
    });
    if (
        typeof document !== 'object' ||
        document === null ||
        !('id' in document) ||
        typeof document.id !== 'string'
    )
        throw new Error('Missing eval id');
    expect(
        JSON.parse(
            await readFile(
                join(value.home, 'evals', document.id, 'result.json'),
                'utf8'
            )
        )
    ).toEqual(document);
    console.log(human.stdout);
    console.log(machine.stdout);
});

test('CLI requires confirmation non-interactively and documents every eval flag', async () => {
    const value = await CliFixture.create();
    expect((await value.run(['eval', 'example'])).stderr).toContain(
        'EVAL_CONFIRMATION_REQUIRED'
    );
    expect(
        (await value.run(['eval', 'example', '--vs', 'other', '--yes'])).stderr
    ).toContain('EVAL_OPTIONS_INVALID');
    const help = await value.run(['eval', '--help']);
    expect(help.code).toBe(0);
    for (const flag of [
        'case',
        'split',
        'vs',
        'trials',
        'parallel',
        'max-cost',
        'runtime',
        'calibrate',
        'json',
        'yes',
        'env-file',
        'env',
    ])
        expect(help.stdout).toContain(`--${flag}`);
});

test('env-file alone authenticates both arms and the judge without exposing supplied secrets', async () => {
    const value = await CliFixture.create();
    const bin = join(value.root, 'bin');
    await mkdir(bin);
    await writeFile(
        join(bin, value.runner),
        `#!/bin/sh\ncase " $* " in *" --list-models "*) if test -z "$OPENAI_API_KEY"; then printf 'provider model\\n'; exit 0; fi ;; esac\nexec ${quote(resolve('test/fixtures/evals/bin/pi'))} "$@"\n`,
        { mode: 0o700 }
    );
    const base = [
        'eval',
        'example',
        '--case',
        'write-summary',
        '--trials',
        '2',
        '--yes',
    ];
    const uncovered = await value.run(base, 'src/cli.ts', false);
    expect(uncovered.code).toBe(3);
    expect(uncovered.stderr).not.toContain('Eval plan:');
    const secret = 'eval-fixture-provider-placeholder';
    const file = join(value.root, 'bindings');
    await writeFile(file, `OPENAI_API_KEY=${secret}\n`);
    const result = await value.run([...base, '--env-file', file], 'src/cli.ts', false);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Eval plan:');
    expect(result.stderr).toContain('Judge:');
    expect(result.stdout).toMatch(/Workbench\s+100% {2}2\/2/);
    expect(result.stdout).toMatch(/openai\/gpt-5.6-terra\s+100% {2}2\/2/);
    const id = /eval_[a-f0-9-]+/.exec(result.stdout)?.[0];
    if (!id) throw new Error('Missing eval id');
    const stored = await readFile(join(value.home, 'evals', id, 'result.json'), 'utf8');
    expect(JSON.parse(stored)).toMatchObject({
        pin: { route: 'openai', judge_route: { provider: 'openai' } },
        trials: [
            { arm: 'plain', passed: true },
            { arm: 'plain', passed: true },
            { arm: 'workbench', passed: true },
            { arm: 'workbench', passed: true },
        ],
    });
    expect(
        [result.stdout, result.stderr, stored].some((text) => text.includes(secret))
    ).toBe(false);
    // Two full CLI evals in subprocesses.
}, 15_000);

test('repeatable env binds declared variables for both arms and every trial but never checks', async () => {
    const value = await CliFixture.create();
    const manifest = join(value.packageDirectory, 'workbench.yml');
    await writeFile(
        manifest,
        `${await readFile(manifest, 'utf8')}env:\n  EVAL_SECRET:\n    required: true\n  EVAL_SECOND:\n    required: true\n`
    );
    const secret = 'eval-fixture-declared-placeholder';
    const bin = join(value.root, 'bin');
    await mkdir(bin);
    await writeFile(
        join(bin, value.runner),
        `#!/bin/sh\ncase " $* " in *" rpc "*) test "$EVAL_SECRET" = ${quote(secret)} && test "$EVAL_SECOND" = second || exit 1 ;; esac\nexec ${quote(resolve('test/fixtures/evals/bin/pi'))} "$@"\n`,
        { mode: 0o700 }
    );
    const check = join(value.packageDirectory, 'evals/train/add-greeting/check');
    await writeFile(
        check,
        `#!/bin/sh\ntest -z "\${EVAL_SECRET+x}" && test -z "\${EVAL_SECOND+x}" && test -z "\${OPENAI_API_KEY+x}" && test "$(cat greeting.txt)" = Hello\n`,
        { mode: 0o700 }
    );
    const file = join(value.root, 'bindings');
    await writeFile(
        file,
        'OPENAI_API_KEY=eval-fixture-provider-placeholder\nEVAL_SECRET=overridden\n'
    );
    const result = await value.run(
        [
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--trials',
            '2',
            '--yes',
            `--env-file=${file}`,
            '--env',
            'EVAL_SECRET=first',
            `--env=EVAL_SECRET=${secret}`,
            '--env',
            'EVAL_SECOND=second',
        ],
        'src/cli.ts',
        false
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Workbench\s+100% {2}2\/2/);
    expect(result.stdout).toMatch(/openai\/gpt-5.6-terra\s+100% {2}2\/2/);
    expect([result.stdout, result.stderr].some((text) => text.includes(secret))).toBe(
        false
    );
    const calibration = await value.run(
        [
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--calibrate',
            '--yes',
            '--env-file',
            file,
            '--env',
            `EVAL_SECRET=${secret}`,
            '--env',
            'EVAL_SECOND=second',
        ],
        'src/cli.ts',
        false
    );
    expect(calibration.code).toBe(0);
});

test('env overrides authenticate a different judge provider', async () => {
    const value = await CliFixture.create();
    await writeFile(
        join(value.packageDirectory, 'evals/eval.yml'),
        'spec: 1\njudge:\n  model: anthropic/claude-sonnet-4-5\n'
    );
    const secret = 'eval-fixture-judge-placeholder';
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'write-summary',
        '--trials',
        '1',
        '--yes',
        '--env',
        `ANTHROPIC_API_KEY=${secret}`,
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('via anthropic');
    expect(result.stdout).toMatch(/Workbench\s+100% {2}1\/1/);
    expect(result.stdout).toMatch(/openai\/gpt-5.6-terra\s+100% {2}1\/1/);
    expect([result.stdout, result.stderr].some((text) => text.includes(secret))).toBe(
        false
    );
});

test('unknown eval options still fail with EVAL_OPTIONS_INVALID without exposing values', async () => {
    const value = await CliFixture.create();
    const secret = 'eval-fixture-option-placeholder';
    const unknown = await value.run([
        'eval',
        'example',
        '--yes',
        `--unknown=${secret}`,
    ]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('EVAL_OPTIONS_INVALID');
    expect(unknown.stderr.includes(secret)).toBe(false);
});

for (const entry of [
    {
        name: 'daytona-only',
        runtimes: '  daytona:\n    class: linux\n    image: example.invalid/expert:1',
        args: [],
    },
    {
        name: 'explicit e2b',
        runtimes:
            '  e2b:\n    image: example.invalid/expert:1\n  docker:\n    image: example.invalid/expert:1',
        args: ['--runtime', 'e2b'],
    },
    { name: 'explicit daytona', runtimes: '  local: {}', args: ['--runtime=daytona'] },
]) {
    test(`CLI refuses ${entry.name} eval before runtime preparation, agent or judge calls`, async () => {
        const value = await CliFixture.create();
        await value.runtimes(entry.runtimes);
        const marker = await value.watchTrials();
        const result = await value.run(
            ['eval', 'example', '--case', 'write-summary', '--yes', ...entry.args],
            'test/fixtures/evals/runtime.ts'
        );
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('EVAL_RUNTIME_UNSUPPORTED');
        expect(result.stderr).toContain('Evals run locally or in Docker');
        expect(result.stderr).toContain('--runtime');
        expect(
            await stat(join(value.root, 'runtime-started')).catch(() => undefined)
        ).toBeUndefined();
        expect(await stat(marker).catch(() => undefined)).toBeUndefined();
    });
}

for (const entry of [
    {
        name: 'first supported Docker runtime',
        runtimes:
            '  daytona:\n    class: linux\n    image: example.invalid/expert:1\n  docker:\n    image: example.invalid/expert:1',
        args: [],
        runtime: 'docker',
    },
    {
        name: 'explicit local runtime',
        runtimes: '  docker:\n    image: example.invalid/expert:1\n  local: {}',
        args: ['--runtime', 'local'],
        runtime: 'local',
    },
]) {
    test(`CLI pins ${entry.name} in calibration without agent or judge calls`, async () => {
        const value = await CliFixture.create();
        await value.runtimes(entry.runtimes);
        const marker = await value.watchTrials();
        const result = await value.run(
            [
                'eval',
                'example',
                '--case',
                'add-greeting',
                '--calibrate',
                '--yes',
                '--json',
                ...entry.args,
            ],
            'test/fixtures/evals/runtime.ts'
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
            pin: { runtime: entry.runtime },
            calibration: [{ passed: true }],
        });
        expect(result.stderr).toContain('Reference and fixture checks');
        expect(
            (await readFile(join(value.root, 'runtime-started'), 'utf8'))
                .trim()
                .split('\n')
        ).toEqual([entry.runtime, entry.runtime, entry.runtime]);
        expect(await stat(marker).catch(() => undefined)).toBeUndefined();
    });
}

test('CLI rejects an undeclared Docker runtime before preparation, agent or judge calls', async () => {
    const value = await CliFixture.create();
    const marker = await value.watchTrials();
    const result = await value.run(
        ['eval', 'example', '--runtime', 'docker', '--yes'],
        'test/fixtures/evals/runtime.ts'
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
        'does not declare runtime: docker. Declared runtimes: local'
    );
    expect(
        await stat(join(value.root, 'runtime-started')).catch(() => undefined)
    ).toBeUndefined();
    expect(await stat(marker).catch(() => undefined)).toBeUndefined();
});
