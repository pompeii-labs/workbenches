import { expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from './cli.fixture.js';

test('CLI overrides every run default and vs replaces configured models', async () => {
    const value = await CliFixture.create();
    await value.runtimes('  docker:\n    image: example.invalid/expert:1\n  local: {}');
    await writeFile(
        join(value.packageDirectory, 'evals/eval.yml'),
        'spec: 1\nrun: { trials: 4, parallel: 2, max_cost: 5, runtime: docker, split: holdout }\ncompare: { models: [anthropic/claude-sonnet-4-5] }\njudge: { model: openai/gpt-5.6-terra }\n'
    );
    const result = await value.run([
        'eval',
        'example',
        '--trials',
        '1',
        '--parallel',
        '3',
        '--max-cost',
        '0',
        '--runtime',
        'local',
        '--split',
        'train',
        '--vs',
        'openai/gpt-5.6-terra',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        pin: { runtime: 'local' },
        plan: {
            trials: 1,
            parallel: 3,
            max_cost: 0,
            cases: [
                { name: 'add-greeting', split: 'train' },
                { name: 'write-summary', split: 'train' },
            ],
            arms: [
                { arm: 'workbench' },
                { arm: 'plain', model: 'openai/gpt-5.6-terra' },
            ],
        },
        trials: [],
    });
    expect(result.stderr).toContain('Total agent runs: 4');
    expect(result.stdout).not.toContain('\u001b');
});

test.each(['configured', 'disabled', 'flag', 'conflict'] as const)(
    'comparison selection: %s',
    async (mode) => {
        const value = await CliFixture.create();
        const marker = await value.watchTrials();
        const config =
            mode === 'disabled' || mode === 'configured' ? 'compare: false\n' : '';
        await writeFile(
            join(value.packageDirectory, 'evals/eval.yml'),
            `spec: 1\nrun: { trials: 1 }\n${config}judge: { model: openai/gpt-5.6-terra }\n`
        );
        const flags =
            mode === 'configured'
                ? ['--vs', 'openai/gpt-5.6-terra']
                : mode === 'flag'
                  ? ['--no-compare']
                  : mode === 'conflict'
                    ? ['--vs', 'openai/gpt-5.6-terra', '--no-compare']
                    : [];
        const result = await value.run([
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--yes',
            '--json',
            ...flags,
        ]);
        if (mode === 'conflict') {
            expect(result.code).toBe(1);
            expect(result.stderr).toContain('--vs cannot be used with --no-compare');
            expect(await stat(marker).catch(() => undefined)).toBeUndefined();
        } else {
            expect(result.code, result.stderr).toBe(0);
            const document = JSON.parse(result.stdout);
            expect(document.trials).toHaveLength(mode === 'configured' ? 2 : 1);
            expect(document.plan.arms[0]).toMatchObject({ arm: 'workbench' });
        }
    }
);

test('each plain model is routed and pinned separately before running identical cases', async () => {
    const value = await CliFixture.create();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--vs',
        'openai/gpt-5.6-terra',
        '--vs',
        'anthropic/claude-sonnet-4-5',
        '--env',
        'ANTHROPIC_API_KEY=fixture-placeholder-not-a-key',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        pin: {
            plain_models: [
                { model: 'openai/gpt-5.6-terra', route: 'openai' },
                { model: 'anthropic/claude-sonnet-4-5', route: 'anthropic' },
            ],
        },
        trials: [
            { arm: 'plain', model: 'anthropic/claude-sonnet-4-5', passed: true },
            { arm: 'plain', model: 'openai/gpt-5.6-terra', passed: true },
            { arm: 'workbench', passed: true },
        ],
    });
    expect(result.stderr).toContain('Total agent runs: 3');
});

test.each(['uncovered', 'unrunnable'] as const)(
    'a %s compare model fails before any model turn',
    async (kind) => {
        const value = await CliFixture.create();
        const marker = await value.watchTrials();
        const model =
            kind === 'uncovered' ? 'anthropic/claude-sonnet-4-5' : 'custom/unrunnable';
        const result = await value.run([
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--vs',
            model,
            '--yes',
        ]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('EVAL_PLAIN_ROUTE_UNAVAILABLE');
        for (const text of [model, value.runner, 'local'])
            expect(result.stderr).toContain(text);
        expect(await stat(marker).catch(() => undefined)).toBeUndefined();
    }
);

test('eval run defaults are used when invocation supplies none', async () => {
    const value = await CliFixture.create();
    const path = join(value.packageDirectory, 'evals/eval.yml');
    await writeFile(
        path,
        `${await readFile(path, 'utf8')}run: { trials: 2, parallel: 2, max_cost: 0, runtime: local, split: holdout }\ncompare: false\n`
    );
    const result = await value.run(['eval', 'example', '--yes', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        plan: {
            trials: 2,
            parallel: 2,
            max_cost: 0,
            cases: [{ name: 'fix-total', split: 'holdout' }],
        },
        trials: [],
    });
});

test('JSON mode disables terminal colors on both streams even with a TTY', async () => {
    const value = await CliFixture.create();
    const result = await value.run(
        [
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--max-cost',
            '0',
            '--yes',
            '--json',
        ],
        'test/fixtures/evals/terminal.ts'
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('\u001b');
    expect(JSON.parse(result.stdout)).toHaveProperty('pin.spec', 1);
});
