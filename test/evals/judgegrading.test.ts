import { expect, test } from 'bun:test';
import { EvalBudget } from '../../src/evals/core/budget.js';
import type { EvalCase, EvalCheck } from '../../src/evals/core/contracts.js';
import { EvalGrade } from '../../src/evals/core/grading.js';
import { EvalJudge } from '../../src/evals/core/judge.js';
import { EvalProof } from '../../src/evals/core/proof.js';
import { EvalScripts } from '../../src/evals/core/scripts.js';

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
    const mixed: EvalCheck[] = [
        { run: 'one', optional: false },
        ...checks,
        { run: 'two', optional: false },
        { run: 'three', id: 'builds', optional: false },
    ];
    const scripts = await new EvalScripts({
        async run(command) {
            return {
                code: 0,
                output: 'script evidence',
                result: JSON.stringify({ checks: [{ id: command, pass: true }] }),
            };
        },
    }).grade(mixed, 1);
    const judge = await new EvalJudge({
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
    const grade = new EvalGrade().combine(mixed, scripts, judge);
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
    const entry: EvalCase = {
        name: 'example',
        directory: 'evals/cases/example',
        timeoutMinutes: 1,
        prompt: 'Job',
        checks,
        solution: { patch: 'solution.patch' },
        mistake: { patch: 'mistake.patch' },
    };
    for (const bad of ['none', 'starting', 'solution', 'mistake']) {
        const proof = await new EvalProof(
            {
                async grade(_entry, files) {
                    const shouldPass =
                        files === 'solution' ? bad !== 'solution' : bad === files;
                    const judge = await new EvalJudge({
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
                    return new EvalGrade().combine(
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
        const budget = new EvalBudget(0.5);
        let calls = 0;
        const judge = new EvalJudge(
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
    const judge = new EvalJudge(
        {
            async run() {
                throw new Error('Must not start');
            },
        },
        () => new EvalBudget(0).mayStart()
    );
    expect((await judge.grade('Job', [], checks)).sessions).toEqual([]);
});
