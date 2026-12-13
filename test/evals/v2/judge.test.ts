import { expect, test } from 'bun:test';
import { EvalV2Judge } from '../../../src/evals/core/v2/judge.js';
import { EvalV2JudgeAnswers } from '../../../src/evals/core/v2/judgeanswers.js';

const checks = [
    { id: 'works', judge: 'It works.', optional: false },
    { id: 'stays', judge: 'It stays.', optional: false },
];
const answer = (id = 'works') => ({
    id,
    answer: 'yes',
    reason: 'Used it.',
    evidence: ['Observed the result.'],
});

test('reads bare, fenced and surrounded JSON without losing valid siblings', () => {
    for (const wrap of [
        (s: string) => s,
        (s: string) => `\`\`\`json\n${s}\n\`\`\``,
        (s: string) => `Result:\n${s}\nDone`,
    ]) {
        const parsed = new EvalV2JudgeAnswers().read(
            wrap(JSON.stringify({ answers: [answer()] })),
            checks
        );
        expect(parsed.get('works')?.answer).toBe('yes');
    }
    for (const invalid of [
        { ...answer(), evidence: [] },
        { ...answer(), reason: 'x'.repeat(501) },
    ]) {
        const parsed = new EvalV2JudgeAnswers().read(
            JSON.stringify({ answers: [invalid, answer('stays'), answer('unknown')] }),
            checks
        );
        expect(parsed.has('works')).toBe(false);
        expect(parsed.get('stays')?.answer).toBe('yes');
        expect(parsed.has('unknown')).toBe(false);
    }
    expect(
        new EvalV2JudgeAnswers()
            .read(JSON.stringify({ answers: [answer(), answer()] }), checks)
            .has('works')
    ).toBe(false);
});

test('retries only open checks once for unclear, missing, invalid, timeout and broken sessions', async () => {
    for (const cause of ['unclear', 'missing', 'invalid', 'timeout', 'broken']) {
        const received: string[][] = [];
        const judge = new EvalV2Judge({
            async run(request) {
                received.push(request.checks.map((c) => c.id));
                if (received.length === 1 && ['timeout', 'broken'].includes(cause))
                    throw new Error(cause);
                const answers =
                    received.length === 1
                        ? [
                              answer('stays'),
                              ...(cause === 'missing'
                                  ? []
                                  : [
                                        {
                                            ...answer(),
                                            answer:
                                                cause === 'unclear'
                                                    ? 'unclear'
                                                    : 'invalid',
                                        },
                                    ]),
                          ]
                        : request.checks.map((c) => answer(c.id));
                return {
                    text: JSON.stringify({ answers }),
                    cost: 0.2,
                    input: 10,
                    output: 5,
                    timeMs: 8,
                };
            },
        });
        const result = await judge.grade('Do the job.', [], checks);
        expect(received).toEqual([
            ['works', 'stays'],
            ['timeout', 'broken'].includes(cause) ? ['works', 'stays'] : ['works'],
        ]);
        expect(result.answers.map((a) => a.answer)).toEqual(['yes', 'yes']);
        expect(result.sessions).toHaveLength(2);
        if (!['timeout', 'broken'].includes(cause)) expect(result.cost).toBe(0.4);
    }
});

test('keeps unresolved checks ungraded and sums sessions without making unknown cost zero', async () => {
    let calls = 0;
    const result = await new EvalV2Judge({
        async run() {
            calls++;
            return {
                text: JSON.stringify({ answers: [{ ...answer(), answer: 'unclear' }] }),
                cost: calls === 1 ? null : 0.3,
                input: 10,
                output: 5,
                timeMs: 8,
            };
        },
    }).grade('Job', [], checks);
    expect(calls).toBe(2);
    expect(result.passed).toBeNull();
    expect(result.cost).toBeNull();
    expect(result.input).toBe(20);
    expect(result.timeMs).toBe(16);
    expect(result.answers[0]?.reason).toBe('Used it.');
});
