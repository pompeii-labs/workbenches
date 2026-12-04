import { expect, test } from 'bun:test';
import { CliFixture } from './cli.fixture.js';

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
