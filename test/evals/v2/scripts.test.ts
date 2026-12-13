import { expect, test } from 'bun:test';
import type { EvalV2Check } from '../../../src/evals/core/v2/contracts.js';
import { EvalV2Scripts } from '../../../src/evals/core/v2/scripts.js';

for (const id of [undefined, 'builds']) {
    for (const code of [0, 1, 2, 124, 126, 127, 137, 143, 200]) {
        test(`script ${id ?? 'reported'} exit ${code}`, async () => {
            const grade = await new EvalV2Scripts({
                async run() {
                    return {
                        code,
                        output: 'first\nlast\n\n',
                        result: '{"checks":[{"id":"reported","pass":true}]}',
                    };
                },
            }).grade([{ run: 'example', optional: false, ...(id ? { id } : {}) }], 1);
            if (code === 126 || code === 127 || (!id && code !== 0))
                expect(grade.problems).toHaveLength(1);
            else {
                expect(grade.problems).toEqual([]);
                expect(grade.answers[0]?.pass).toBe(code === 0);
                if (id && code !== 0) expect(grade.answers[0]?.note).toBe('last');
            }
        });
    }
    test(`script ${id ?? 'reported'} signal termination is not a no`, async () => {
        const grade = await new EvalV2Scripts({
            async run() {
                return { code: 143, signal: 'SIGTERM', output: 'last' };
            },
        }).grade([{ run: 'command', optional: false, ...(id ? { id } : {}) }], 1);
        expect(grade.passed).toBeNull();
        expect(grade.problems[0]?.message).toContain('SIGTERM');
        expect(grade.problems[0]?.output).toBe('last');
    });
    test(`script ${id ?? 'reported'} runtime error retains cause and runs remaining checks`, async () => {
        let calls = 0;
        const grade = await new EvalV2Scripts({
            async run() {
                calls++;
                throw new Error('connection was closed');
            },
        }).grade(
            [
                { run: 'first', optional: false, ...(id ? { id } : {}) },
                { run: 'second', id: 'second', optional: false },
            ],
            1
        );
        expect(calls).toBe(2);
        expect(grade.passed).toBeNull();
        expect(
            grade.problems.every((problem) =>
                problem.message.includes('connection was closed')
            )
        ).toBe(true);
    });
}

for (const result of [
    undefined,
    '',
    '{}',
    '{"checks":[]}',
    '{"checks":[{"id":"Bad","pass":true}]}',
    '{"checks":[{"id":"good","pass":1}]}',
    '{"checks":[{"id":"good","pass":true,"optional":"false"}]}',
    '{"checks":[{"id":"good","pass":true,"extra":false}]}',
    '{"checks":[{"id":"good","pass":true},{"id":"good","pass":false}]}',
    JSON.stringify({ checks: [{ id: 'good', pass: false, note: 'a'.repeat(2001) }] }),
]) {
    test(`invalid reported result ${result?.slice(0, 70)}`, async () => {
        const grade = await new EvalV2Scripts({
            async run() {
                return {
                    code: 0,
                    output: '',
                    ...(result === undefined ? {} : { result }),
                };
            },
        }).grade([{ run: 'report', optional: false }], 1);
        expect(grade.passed).toBeNull();
        expect(grade.problems[0]?.message).toContain('report');
    });
}

test('reported ids cannot collide with declared judge or script ids', async () => {
    const checks: EvalV2Check[] = [
        { run: 'report', optional: false },
        { id: 'same', judge: 'Correct', optional: false },
    ];
    const grade = await new EvalV2Scripts({
        async run() {
            return {
                code: 0,
                output: '',
                result: '{"checks":[{"id":"same","pass":true}]}',
            };
        },
    }).grade(checks, 1);
    expect(grade.problems[0]?.message).toContain('same');
});

test('a multibyte output tail stays valid and within 16 KiB', async () => {
    const grade = await new EvalV2Scripts({
        async run() {
            return { code: 1, output: `${'é'.repeat(20000)}\nlast` };
        },
    }).grade([{ id: 'correct', run: 'command', optional: false }], 1);
    const output = grade.answers[0]?.output ?? '';
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(16384);
    expect(output).not.toContain('\ufffd');
    expect(grade.answers[0]?.note).toBe('last');
});
