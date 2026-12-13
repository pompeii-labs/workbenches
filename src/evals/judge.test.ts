import { expect, test } from 'bun:test';
import { EvalCostGuard } from './core/costguard.js';
import { EvalJudge, type JudgeInput } from './core/judge.js';

test('an unknown judge charge blocks retries and later calls only with a cap', async () => {
    for (const capped of [false, true]) {
        let calls = 0;
        const guard = new EvalCostGuard(capped ? 10 : undefined);
        const judge = new EvalJudge(
            {
                complete: async () => {
                    calls++;
                    return {
                        value: {},
                        complete: false,
                        cost: null,
                        cost_unknown: true,
                        inputTokens: 10,
                        outputTokens: 5,
                    };
                },
            },
            'example/model',
            guard
        );
        await expect(judge.grade(input)).rejects.toMatchObject({
            cost: null,
            cost_unknown: true,
        });
        expect(calls).toBe(capped ? 1 : 2);
        if (capped) {
            await expect(judge.grade(input)).rejects.toMatchObject({
                code: 'EVAL_COST_UNKNOWN',
            });
            expect(calls).toBe(1);
        }
    }
});

test('an unread agent charge blocks its judge before any paid call', async () => {
    let calls = 0;
    const guard = new EvalCostGuard(10);
    guard.record(true);
    const judge = new EvalJudge(
        {
            complete: async () => {
                calls++;
                throw new Error('Must not spend');
            },
        },
        'example/model',
        guard
    );
    await expect(judge.grade(input)).rejects.toMatchObject({
        code: 'EVAL_COST_UNKNOWN',
    });
    expect(calls).toBe(0);
});

test('subscription judge calls with a cap remain unpriced without stopping retries', async () => {
    let calls = 0;
    const guard = new EvalCostGuard(10);
    const judged = await new EvalJudge(
        {
            complete: async () => ({
                complete: ++calls > 1,
                value: { verdicts: [{ id: 'clarity', score: 1, reason: 'Clear' }] },
                cost: null,
                inputTokens: 1,
                outputTokens: 1,
            }),
        },
        'example/model',
        guard
    ).grade(input);
    expect(calls).toBe(2);
    expect(judged.cost).toBeNull();
    expect(judged).not.toHaveProperty('cost_unknown');
    expect(guard.stopped).toBe(false);
});

const input: JudgeInput = {
    prompt: 'Write a summary',
    diff: '+Summary',
    finalResponse: 'Done',
    rubric: {
        criteria: [{ id: 'clarity', weight: 2, description: 'Clear' }],
        body: 'Reward clarity',
    },
};

test('retries invalid or incomplete answers once and retains both calls usage', async () => {
    let calls = 0;
    const result = await new EvalJudge(
        {
            async complete(request) {
                expect(request.schema).toHaveProperty('properties.verdicts');
                calls++;
                return {
                    value:
                        calls === 1
                            ? {}
                            : {
                                  verdicts: [
                                      { id: 'clarity', score: 0.8, reason: 'Clear' },
                                  ],
                              },
                    complete: true,
                    cost: 0.01,
                    inputTokens: 100,
                    outputTokens: 50,
                };
            },
        },
        'example/model'
    ).grade(input);
    expect(calls).toBe(2);
    expect(result.cost).toBe(0.02);
    expect(result.verdicts).toEqual([
        { id: 'clarity', score: 0.8, weight: 2, required: false, note: 'Clear' },
    ]);
});

test('repeated refusals are grading infrastructure failures', async () => {
    let calls = 0;
    await expect(
        new EvalJudge(
            {
                async complete() {
                    calls++;
                    return {
                        value: null,
                        complete: false,
                        cost: 0,
                        inputTokens: 0,
                        outputTokens: 0,
                    };
                },
            },
            'example/model'
        ).grade(input)
    ).rejects.toMatchObject({ code: 'EVAL_JUDGE_FAILED' });
    expect(calls).toBe(2);
});

test('embedded judge connections receive a bounded diff and explicit truncation flag', async () => {
    const judge = new EvalJudge(
        {
            async complete(request) {
                expect(request.input.diff.length).toBeLessThanOrEqual(200000);
                expect(request.input.diffTruncated).toBe(true);
                expect(request.input.diff).toContain('Diff truncated');
                return {
                    value: { verdicts: [{ id: 'clarity', score: 1, reason: 'Clear' }] },
                    complete: true,
                    cost: 0,
                    inputTokens: 1,
                    outputTokens: 1,
                };
            },
        },
        'fixture/model'
    );
    await judge.grade({ ...input, diff: 'x'.repeat(250000) });
});
