import { expect, test } from 'bun:test';
import { EvalV2Budget } from '../../../src/evals/core/v2/budget.js';
import type { EvalV2Case, EvalV2Check } from '../../../src/evals/core/v2/contracts.js';
import { EvalV2Grade } from '../../../src/evals/core/v2/grading.js';
import { EvalV2Judge } from '../../../src/evals/core/v2/judge.js';
import { EvalV2Proof } from '../../../src/evals/core/v2/proof.js';
import { EvalV2Scripts } from '../../../src/evals/core/v2/scripts.js';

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

test('script and judge answers keep case order, including open checks and reporting commands', async () => {
    const mixed: EvalV2Check[] = [
        { run: 'one', optional: false },
        ...checks,
        { run: 'two', optional: false },
        { run: 'three', id: 'builds', optional: false },
    ];
    const scripts = await new EvalV2Scripts({
        async run(command) {
            return {
                code: 0,
                output: 'script evidence',
                result: JSON.stringify({ checks: [{ id: command, pass: true }] }),
            };
        },
    }).grade(mixed, 1);
    const judge = await new EvalV2Judge({
        async run() {
            return {
                text: JSON.stringify({ answers: [answer()] }),
                cost: 0.1,
                input: 1,
                output: 1,
                timeMs: 1,
            };
        },
    }).grade('Job', [], mixed);
    const grade = new EvalV2Grade().combine(mixed, scripts, judge);
    expect(grade.answers.map((answer) => answer.id)).toEqual([
        'one',
        'works',
        'stays',
        'two',
        'builds',
    ]);
    expect(grade.answers.map((answer) => answer.pass)).toEqual([
        true,
        true,
        null,
        true,
        true,
    ]);
    expect(grade.passed).toBeNull();
    expect(grade.problems[0]?.check).toBe('stays');
});

test('calibration proves starting and mistake failures and every required solution answer with judges', async () => {
    const entry: EvalV2Case = {
        name: 'example',
        directory: 'evals/cases/example',
        timeoutMinutes: 1,
        prompt: 'Job',
        checks,
        solution: { patch: 'solution.patch' },
        mistake: { patch: 'mistake.patch' },
    };
    for (const bad of ['none', 'starting', 'solution', 'mistake']) {
        const proof = await new EvalV2Proof(
            {
                async grade(_entry, files) {
                    const shouldPass =
                        files === 'solution' ? bad !== 'solution' : bad === files;
                    const judge = await new EvalV2Judge({
                        async run() {
                            return {
                                text: JSON.stringify({
                                    answers: checks.map((check) => ({
                                        ...answer(check.id),
                                        answer: shouldPass ? 'yes' : 'no',
                                    })),
                                }),
                                cost: 0.1,
                                input: 1,
                                output: 1,
                                timeMs: 1,
                            };
                        },
                    }).grade(entry.prompt, [], checks);
                    return new EvalV2Grade().combine(
                        checks,
                        {
                            passed: true,
                            answers: [],
                            problems: [],
                            judge: checks.map((c) => c.id),
                        },
                        judge
                    );
                },
            },
            true
        ).run([entry], 1);
        expect(proof.passed).toBe(bad === 'none');
        expect(proof.calibration.every((row) => row.status !== 'needs the judge')).toBe(
            true
        );
        if (bad !== 'none')
            expect(proof.calibration.find((row) => row.files === bad)?.status).toBe(
                'refused'
            );
    }
});

test('the cost cap prevents new sessions and retries, including unread charges', async () => {
    for (const cost of [0.5, null]) {
        const budget = new EvalV2Budget(0.5);
        let calls = 0;
        const judge = new EvalV2Judge(
            {
                async run() {
                    calls++;
                    return { text: '', cost, input: 1, output: 1, timeMs: 1 };
                },
            },
            () => budget.mayStart(),
            (session) => budget.charge(session)
        );
        expect((await judge.grade('Job', [], checks)).passed).toBeNull();
        expect((await judge.grade('Job', [], checks)).passed).toBeNull();
        expect(calls).toBe(1);
    }
    const judge = new EvalV2Judge(
        {
            async run() {
                throw new Error('Must not start');
            },
        },
        () => new EvalV2Budget(0).mayStart()
    );
    expect((await judge.grade('Job', [], checks)).sessions).toEqual([]);
});
