import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CliFixture } from './cli.fixture.js';

test('CLI preserves unread spending and stops capped attempts and their judge calls', async () => {
    const value = await CliFixture.create();
    const bin = join(value.root, 'bin');
    await mkdir(bin);
    await writeFile(
        join(bin, value.runner),
        (
            await readFile(resolve('test/fixtures/evals/bin', value.runner), 'utf8')
        ).replace('cost: { total: 0.01 }', 'cost: undefined'),
        { mode: 0o700 }
    );
    const args = [
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--no-compare',
        '--trials',
        '2',
        '--yes',
    ];
    const capped = await value.run([...args, '--max-cost', '5', '--json']);
    expect(capped.code, capped.stderr).toBe(0);
    const recorded: unknown = JSON.parse(capped.stdout);
    expect(recorded).toMatchObject({
        cap_reached: false,
        stopped_cost_unknown: true,
        trials: [{ agent_cost: null, cost_unknown: true }],
        summary: { arms: { workbench: { cost_unknown: true, unpriced_trials: 1 } } },
    });
    expect(capped.stdout.match(/"final_response_length":/gu)).toHaveLength(1);
    const uncapped = await value.run([...args, '--json']);
    expect(uncapped.code, uncapped.stderr).toBe(0);
    expect(uncapped.stdout.match(/"final_response_length":/gu)).toHaveLength(2);
    expect(JSON.parse(uncapped.stdout)).not.toHaveProperty('stopped_cost_unknown');
    const human = await value.run([...args, '--max-cost', '5']);
    expect(human.stdout).toContain('Stopped because a cost was unknown');
    expect(human.stdout).not.toContain('Cost cap reached');

    const judged = await value.run([
        'eval',
        'example',
        '--case',
        'write-summary',
        '--no-compare',
        '--max-cost',
        '5',
        '--yes',
        '--json',
    ]);
    expect(JSON.parse(judged.stdout)).toMatchObject({
        stopped_cost_unknown: true,
        trials: [
            {
                agent_cost: null,
                judge_cost: 0,
                cost_unknown: true,
                infra_failure: { code: 'EVAL_COST_UNKNOWN', phase: 'judge' },
            },
        ],
    });
    // Four CLI processes run one after another.
}, 15_000);

test.each(['recovered', 'unrecovered'])(
    'CLI exits according to %s before-work failures',
    async (mode) => {
        const value = await CliFixture.create();
        const result = await value.run(
            [
                'eval',
                'example',
                '--case',
                'add-greeting',
                '--no-compare',
                '--trials',
                '1',
                '--yes',
                '--json',
                mode,
            ],
            'test/fixtures/evals/retry.ts'
        );
        expect(result.code, result.stdout + result.stderr).toBe(
            mode === 'recovered' ? 0 : 1
        );
        expect(JSON.parse(result.stdout)).toMatchObject({
            trials: [
                { trial: 1, infra_failure: { before_work: true } },
                mode === 'recovered'
                    ? { trial: 1, passed: true, score: 1 }
                    : { trial: 1, infra_failure: { before_work: true } },
            ],
        });
    }
);

test('a measurement stopped at the cap without infrastructure failures exits zero', async () => {
    const value = await CliFixture.create();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--max-cost',
        '0',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        cap_reached: true,
        trials: [],
    });
});

test('a graded retry recovers even failed work, but a different trial number does not', async () => {
    const value = await CliFixture.create();
    const args = [
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--no-compare',
        '--trials',
        '2',
        '--yes',
        '--json',
    ];
    const recovered = await value.run(
        [...args, 'recovered-failed-work'],
        'test/fixtures/evals/retry.ts'
    );
    expect(recovered.code, recovered.stdout + recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
        trials: [
            { trial: 1, passed: null },
            { trial: 1, passed: false },
            { trial: 2, passed: false },
        ],
    });
    const unrecovered = await value.run(
        [...args, 'unrecovered-slot'],
        'test/fixtures/evals/retry.ts'
    );
    expect(unrecovered.code, unrecovered.stdout + unrecovered.stderr).toBe(1);
    expect(JSON.parse(unrecovered.stdout)).toMatchObject({
        trials: [
            { trial: 1, passed: null },
            { trial: 1, passed: null },
            { trial: 2, passed: true },
        ],
    });
});
