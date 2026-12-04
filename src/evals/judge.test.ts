import { expect, test } from 'bun:test';
import { EvalJudge, type JudgeInput } from './core/judge.js';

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
