import { expect, test } from 'bun:test';
import { EvalV2Budget } from '../../../src/evals/core/v2/budget.js';
import { EvalV2Judge } from '../../../src/evals/core/v2/judge.js';
import { EvalV2Order } from '../../../src/evals/core/v2/order.js';
import type { EvalV2ResultAttempt } from '../../../src/evals/core/v2/resulttypes.js';
import { EvalV2Suite } from '../../../src/evals/core/v2/suite.js';

const entry = {
    name: 'task',
    directory: 'evals/cases/task',
    prompt: 'Work',
    timeoutMinutes: 1,
    checks: [],
};

test('in memory scheduling caps parallel work, counts judge spend and names unknown calls', async () => {
    for (const unknown of [false, true]) {
        const saved: EvalV2ResultAttempt[][] = [];
        let active = 0;
        let peak = 0;
        const result = await new EvalV2Suite(
            new EvalV2Order([entry], ['next'], 4),
            2,
            {
                async run(slot, _tries, charge) {
                    peak = Math.max(peak, ++active);
                    await Promise.resolve();
                    charge(
                        { billing: 'api', cost: unknown ? null : 1, estimate: null },
                        'judge task'
                    );
                    active--;
                    return {
                        beforeWork: false,
                        attempt: {
                            case: slot.entry.name,
                            setup: slot.setup,
                            number: slot.trial,
                            tries: 1,
                            status: 'ungraded',
                            reason: 'open check',
                            steps: [],
                        },
                    };
                },
            },
            {
                async save(rows) {
                    saved.push([...rows]);
                },
            },
            () => '2026-01-01T00:00:00Z',
            1
        ).run();
        expect(peak).toBe(2);
        expect(result.attempts.filter((row) => row.status === 'not_run')).toHaveLength(
            2
        );
        expect(result.attempts.at(-1)?.reason).toContain(
            unknown ? 'judge task' : 'cap'
        );
        expect(saved.length).toBeGreaterThanOrEqual(4);
    }
});

test('subscription estimates do not stop attempts and failures after work are not retried', async () => {
    let calls = 0;
    const result = await new EvalV2Suite(
        new EvalV2Order([entry], ['next'], 4),
        1,
        {
            async run(slot, tries, charge) {
                calls++;
                charge({ billing: 'subscription', cost: 0, estimate: 50 }, 'agent');
                return {
                    beforeWork: false,
                    attempt: {
                        case: entry.name,
                        setup: slot.setup,
                        number: slot.trial,
                        tries,
                        status: 'broken',
                        reason: 'after work',
                        steps: [],
                    },
                };
            },
        },
        { async save() {} },
        () => '',
        1
    ).run();
    expect(calls).toBe(4);
    expect(result.attempts.every((row) => row.tries === 1)).toBe(true);
});

test('one retry in the same slot and three consecutive prework breaks stop the setup', async () => {
    let calls = 0;
    const result = await new EvalV2Suite(
        new EvalV2Order([entry], ['next'], 5),
        1,
        {
            async run(slot, tries) {
                calls++;
                return {
                    beforeWork: true,
                    attempt: {
                        case: entry.name,
                        setup: slot.setup,
                        number: slot.trial,
                        tries,
                        status: 'broken',
                        reason: 'unavailable',
                        steps: [],
                    },
                };
            },
        },
        { async save() {} },
        () => ''
    ).run();
    expect(calls).toBe(6);
    expect(result.attempts.map((row) => row.tries)).toEqual([2, 2, 2, 0, 0]);
    expect(result.attempts.at(-1)?.reason).toBe('unavailable');
});

test('calibration subscriptions allow a second judge session under a cap', async () => {
    const budget = new EvalV2Budget(1);
    let calls = 0;
    const grade = await new EvalV2Judge(
        {
            async run() {
                calls++;
                return {
                    text:
                        calls === 1
                            ? ''
                            : '{"answers":[{"id":"works","answer":"yes","reason":"Observed","evidence":["Worked"]}]}',
                    cost: 0,
                    charge: { billing: 'subscription', cost: 0, estimate: 100 },
                    input: 1,
                    output: 1,
                    timeMs: 1,
                };
            },
        },
        () => budget.mayStart(),
        (session) => budget.charge(session)
    ).grade('Work', [], [{ id: 'works', optional: false, judge: 'Works' }]);
    expect(calls).toBe(2);
    expect(grade.passed).toBe(true);
    expect(budget.mayStart()).toBe(true);
});

test('a recovered prework failure stays in the same slot and grading is never repeated', async () => {
    const calls: number[] = [];
    const result = await new EvalV2Suite(
        new EvalV2Order([entry], ['next'], 1),
        1,
        {
            async run(slot, tries) {
                calls.push(tries);
                return {
                    beforeWork: tries === 1,
                    attempt: {
                        case: entry.name,
                        setup: slot.setup,
                        number: slot.trial,
                        tries,
                        status: tries === 1 ? 'broken' : 'ungraded',
                        reason: 'open check',
                        steps: [],
                    },
                };
            },
        },
        { async save() {} },
        () => ''
    ).run();
    expect(calls).toEqual([1, 2]);
    expect(result.attempts[0]?.tries).toBe(2);
    expect(result.attempts[0]?.status).toBe('ungraded');
});

test('a started slot keeps its prework retry when another charge reaches the cap', async () => {
    let calls = 0;
    const result = await new EvalV2Suite(
        new EvalV2Order([entry], ['next'], 2),
        1,
        {
            async run(slot, tries, charge) {
                calls++;
                charge({ billing: 'api', cost: 1, estimate: 1 }, 'agent');
                return {
                    beforeWork: tries === 1,
                    attempt: {
                        case: entry.name,
                        setup: slot.setup,
                        number: slot.trial,
                        tries,
                        status: tries === 1 ? 'broken' : 'ungraded',
                        reason: 'open check',
                        steps: [],
                    },
                };
            },
        },
        { async save() {} },
        () => '',
        1
    ).run();
    expect(calls).toBe(2);
    expect(result.attempts.map((row) => row.tries)).toEqual([2, 0]);
});
