import { expect, test } from 'bun:test';
import { EvalV2Result } from '../../../src/evals/core/v2/result.js';
import type { EvalV2ResultData } from '../../../src/evals/core/v2/resulttypes.js';
import { EvalV2Report } from '../../../src/evals/v2/report.js';
import { at, attempt, data } from './resultfixture.js';

interface Outcome {
    /** Passes each case when true, or only the cases it returns true for. */
    pass: boolean | ((index: number) => boolean);
    cost?: number | null;
    judge?: number;
    estimate?: number;
    time?: number;
    /** Optional checks answered yes, of ten. */
    extra?: number;
}

function evaluation(count: number, outcomes: Record<string, Outcome>) {
    const input: EvalV2ResultData = data(count);
    const setup = at(input.setups);
    input.setups = Object.keys(outcomes).map((name) => ({ ...setup, name }));
    input.baseline = null;
    input.attempts = input.cases.flatMap((entry, index) =>
        Object.entries(outcomes).map(([name, outcome]) => {
            const { pass, cost = 0.1, judge = 0.1, time = 60000 } = outcome;
            const row = attempt(
                entry.name,
                name,
                typeof pass === 'boolean' ? pass : pass(index)
            );
            const step = at(row.steps);
            step.agent =
                outcome.estimate === undefined
                    ? { billing: 'api', cost, estimate: null }
                    : { billing: 'subscription', cost: 0, estimate: outcome.estimate };
            step.judge.cost = judge;
            step.time_ms = time;
            for (let check = 0; outcome.extra !== undefined && check < 10; check++)
                step.answers.push({
                    id: `extra${check}`,
                    source: 'script',
                    optional: true,
                    pass: check < outcome.extra,
                    evidence: [],
                });
            return row;
        })
    );
    return input;
}

const winner = (input: EvalV2ResultData) => EvalV2Result.build(input).summary.winner;

test('correctness beats price, and price beats speed', () => {
    expect(
        winner(
            evaluation(1, {
                right: { pass: true, cost: 9, time: 900000 },
                wrong: { pass: false, cost: 0.01, time: 1 },
            })
        )
    ).toEqual({ setup: 'right', reason: 'passes', early: true });
    expect(
        winner(
            evaluation(1, {
                cheap: { pass: true, cost: 0.01, extra: 4 },
                better: { pass: true, cost: 9, extra: 5 },
            })
        )
    ).toEqual({ setup: 'better', reason: 'score', early: true });
    expect(
        winner(
            evaluation(1, {
                fast: { pass: true, cost: 0.2, time: 1 },
                cheap: { pass: true, cost: 0.1, time: 900000 },
            })
        )
    ).toEqual({ setup: 'cheap', reason: 'cost', early: true });
});

test('a price within ten percent is a tie that speed breaks', () => {
    const setups = (cost: number) => ({
        cheap: { pass: true, cost: 1, time: 2000 },
        fast: { pass: true, cost, time: 1000 },
    });
    expect(winner(evaluation(1, setups(1.1)))).toMatchObject({
        setup: 'fast',
        reason: 'time',
    });
    expect(winner(evaluation(1, setups(1.11)))).toMatchObject({
        setup: 'cheap',
        reason: 'cost',
    });
});

test("the judge's cost never decides, and a subscription counts at its API price", () => {
    expect(
        winner(
            evaluation(1, {
                plain: { pass: true, cost: 0.1, judge: 5 },
                other: { pass: true, cost: 0.2, judge: 0 },
            })
        ).setup
    ).toBe('plain');
    expect(
        winner(
            evaluation(1, {
                subscription: { pass: true, estimate: 2 },
                api: { pass: true, cost: 1 },
            })
        ).setup
    ).toBe('api');
});

test('a win is early until the cases settle it against every other setup', () => {
    const two = (count: number) =>
        winner(evaluation(count, { good: { pass: true }, bad: { pass: false } }));
    expect(two(5).early).toBe(true);
    expect(two(6).early).toBe(false);
    const three = (count: number) =>
        winner(
            evaluation(count, {
                good: { pass: true, cost: 0.1 },
                bad: { pass: false },
                dear: { pass: true, cost: 0.2 },
            })
        );
    expect(three(6)).toEqual({ setup: 'good', reason: 'cost', early: true });
    expect(three(7)).toEqual({ setup: 'good', reason: 'cost', early: false });
    expect(
        winner(
            evaluation(20, {
                good: { pass: (index) => index < 11 },
                close: { pass: (index) => index >= 10 },
            })
        )
    ).toEqual({ setup: 'good', reason: 'passes', early: true });
});

test('nothing wins without a fair, readable comparison', () => {
    const none = (input: EvalV2ResultData) => {
        const result = winner(input);
        expect(result.setup).toBeNull();
        return result.reason;
    };
    expect(none(evaluation(1, { only: { pass: true } }))).toBe('one_setup');
    expect(none(evaluation(1, { a: { pass: false }, b: { pass: false } }))).toBe(
        'no_passes'
    );
    expect(none(evaluation(1, { a: { pass: true }, b: { pass: true } }))).toBe('tie');
    expect(
        none(evaluation(1, { a: { pass: true, cost: null }, b: { pass: true } }))
    ).toBe('unknown_cost');
    const uneven = evaluation(2, { a: { pass: true }, b: { pass: false } });
    Object.assign(at(uneven.attempts), { status: 'broken', reason: 'lost' });
    expect(none(uneven)).toBe('different_cases');
    expect(new EvalV2Report(EvalV2Result.build(uneven)).text()).toStartWith(
        "No winner. The setups weren't all graded on the same cases."
    );
});

test('an unknown price cannot hide a setup that is more correct', () => {
    expect(
        winner(evaluation(1, { a: { pass: true, cost: null }, b: { pass: false } }))
    ).toMatchObject({ setup: 'a', reason: 'passes' });
});

test('the winner leads the report and the table', () => {
    const text = new EvalV2Report(
        EvalV2Result.build(
            evaluation(7, {
                slow: { pass: true, time: 120000 },
                fast: { pass: true, time: 60000 },
            })
        )
    ).text();
    expect(text).toStartWith(
        'Winner: fast\nAs correct as the next best at about the same price, and faster.\n'
    );
    expect(text.indexOf('\nfast ')).toBeLessThan(text.indexOf('\nslow '));
});
