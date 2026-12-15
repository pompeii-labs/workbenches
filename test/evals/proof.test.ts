import { expect, test } from 'bun:test';
import type { EvalCase } from '../../src/evals/core/contracts.js';
import { EvalProof } from '../../src/evals/core/proof.js';

for (const judge of [false, true])
    for (const files of ['starting', 'solution', 'mistake'] as const)
        for (const pass of [false, true])
            for (const kind of ['commit', 'patch'] as const) {
                test(`${kind} ${files} ${pass ? 'passes' : 'fails'} ${judge ? 'with' : 'without'} judge`, async () => {
                    const entry: EvalCase = {
                        name: 'example',
                        directory: 'evals/cases/example',
                        timeoutMinutes: 1,
                        prompt: 'Task',
                        solution:
                            kind === 'patch'
                                ? { patch: 'solution.patch' }
                                : { commit: 'abcdef0' },
                        mistake:
                            kind === 'patch'
                                ? { patch: 'mistake.patch' }
                                : { commit: 'abcdef1' },
                        checks: [
                            { run: 'check', id: 'correct', optional: false },
                            ...(judge
                                ? [{ id: 'review', judge: 'Correct', optional: false }]
                                : []),
                        ],
                    };
                    const result = await new EvalProof({
                        async grade(_entry, current) {
                            const passed =
                                current === files ? pass : current === 'solution';
                            return {
                                passed,
                                answers: [
                                    {
                                        id: 'correct',
                                        pass: passed,
                                        optional: false,
                                        note: 'reason',
                                        output: '',
                                    },
                                ],
                                problems: [],
                                judge: [],
                            };
                        },
                    }).run([entry], 2);
                    const row = result.calibration.find((row) => row.files === files);
                    expect(row?.status).toBe(
                        files === 'solution'
                            ? pass
                                ? 'proven'
                                : 'refused'
                            : !pass
                              ? 'proven'
                              : judge
                                ? 'needs the judge'
                                : 'refused'
                    );
                    if (row?.status === 'refused')
                        expect(row.checks).toEqual([{ id: 'correct', note: 'reason' }]);
                });
            }

test('all refused cases and grading causes are returned in case order under parallelism', async () => {
    const entries: EvalCase[] = ['first', 'second'].map((name) => ({
        name,
        directory: `evals/cases/${name}`,
        timeoutMinutes: 1,
        prompt: 'Task',
        checks: [{ run: 'check', id: 'correct', optional: false }],
    }));
    const result = await new EvalProof({
        async grade(entry) {
            if (entry.name === 'second') throw new Error('runtime unavailable');
            return {
                passed: true,
                answers: [{ id: 'correct', pass: true, optional: false, output: '' }],
                problems: [],
                judge: [],
            };
        },
    }).run(entries, 2);
    expect(result.passed).toBe(false);
    expect(result.calibration.map((row) => row.status)).toEqual([
        'refused',
        'grading problem',
    ]);
    expect(result.calibration[1]?.problems).toEqual(['runtime unavailable']);
});

test('judge-only cases do not start a runtime and stepped cases test only the first step', async () => {
    let calls = 0;
    const result = await new EvalProof({
        async grade() {
            calls++;
            throw new Error('must not run');
        },
    }).run(
        [
            {
                name: 'example',
                directory: 'evals/cases/example',
                timeoutMinutes: 1,
                steps: [
                    {
                        prompt: 'First',
                        timeoutMinutes: 1,
                        checks: [{ id: 'correct', judge: 'Correct', optional: false }],
                    },
                    {
                        prompt: 'Second',
                        timeoutMinutes: 1,
                        checks: [{ run: 'check', optional: false }],
                    },
                ],
            },
        ],
        1
    );
    expect(result.passed).toBe(true);
    expect(calls).toBe(0);
    expect(result.calibration[0]).toMatchObject({
        status: 'needs the judge',
        judge: ['correct'],
    });
});
