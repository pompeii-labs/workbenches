import { expect, test } from 'bun:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../../schemas/eval/v2/result.schema.json' with { type: 'json' };
import { EvalV2Result } from '../../../src/evals/core/v2/result.js';
import { EvalV2Report } from '../../../src/evals/v2/report.js';
import { at, attempt, data } from './resultfixture.js';

test('paired case scores, ties, omissions and Holm decide verdicts', () => {
    for (const [up, down, verdict] of [
        [8, 0, 'better'],
        [12, 7, 'unclear'],
        [5, 0, 'unclear'],
        [0, 8, 'worse'],
    ] as const) {
        const input = data(up + down);
        input.attempts = input.cases.flatMap((entry, index) => [
            attempt(entry.name, 'next', index < up),
            attempt(entry.name, 'last', index >= up),
        ]);
        const comparison = EvalV2Result.build(input).summary.comparisons[0];
        expect(comparison?.verdict).toBe(verdict);
        expect(comparison?.up).toBe(up);
        expect(comparison?.down).toBe(down);
        if (up === 5) expect(comparison?.reason).toContain('5 changed cases');
    }
    const input = data(6);
    input.setups.push({ ...at(input.setups), name: 'other' });
    input.attempts = input.cases.flatMap((entry, index) => [
        attempt(entry.name, 'last', false),
        attempt(entry.name, 'next', true),
        attempt(entry.name, 'other', index === 0),
    ]);
    const comparison = EvalV2Result.build(input).summary.comparisons[0];
    expect(comparison?.p_value).toBeLessThan(0.05);
    expect(comparison?.adjusted_p).toBeGreaterThanOrEqual(0.05);
    expect(comparison?.verdict).toBe('unclear');
    input.attempts[0] = {
        ...attempt('case0', 'last', false),
        status: 'ungraded',
        reason: 'judge unavailable',
    };
    const omitted = EvalV2Result.build(input).summary.comparisons[0];
    expect(omitted?.omitted_cases).toEqual(['case0']);
});

test('all steps and optional answers score, required answers decide passes', () => {
    const input = data(1);
    const row = attempt('case0', 'next', true);
    row.steps.push({
        ...at(row.steps),
        answers: [
            {
                id: 'extra',
                source: 'script',
                pass: false,
                optional: true,
                evidence: [],
            },
        ],
    });
    input.cases[0]?.steps.push({ prompt: 'Continue', checks: [] });
    input.attempts = [row];
    let result = EvalV2Result.build(input);
    expect(result.summary.setups[0]?.score).toBe(0.5);
    expect(result.summary.setups[0]?.passed).toBe(1);
    at(at(row.steps, 1).answers).optional = false;
    result = EvalV2Result.build(input);
    expect(result.summary.setups[0]?.passed).toBe(0);
    expect(result.cases[0]?.steps[1]?.checks[0]?.id).toBe('extra');
});

test('unknown spend, failed and ungraded spend, subscriptions and zero passes', () => {
    const input = data(1);
    const passed = attempt('case0', 'next', true);
    const unknown = attempt('case0', 'next', false, 2);
    unknown.status = 'ungraded';
    unknown.reason = 'no judge';
    at(unknown.steps).agent.cost = null;
    input.attempts = [passed, unknown];
    let summary = EvalV2Result.build(input).summary;
    expect(summary.setups[0]?.score).toBe(1);
    expect(summary.setups[0]?.cost.total).toBeNull();
    expect(summary.setups[0]?.cost.known).toBeCloseTo(0.3);
    expect(summary.setups[0]?.cost_per_pass).toBeNull();
    at(passed.steps).agent.billing = 'subscription';
    at(passed.steps).agent.cost = 5;
    at(passed.steps).agent.estimate = 0.6;
    input.attempts = [passed];
    summary = EvalV2Result.build(input).summary;
    expect(summary.setups[0]?.agent_cost.total).toBe(0);
    expect(summary.setups[0]?.agent_estimate.total).toBe(0.6);
    expect(new EvalV2Report(EvalV2Result.build(input)).text()).toContain('estimate');
    at(passed.steps).agent.estimate = null;
    expect(new EvalV2Report(EvalV2Result.build(input)).text()).toContain(
        'subscription'
    );
    at(at(passed.steps).answers).pass = false;
    expect(EvalV2Result.build(input).summary.setups[0]?.cost_per_pass).toBeNull();
});

test('no baseline has no comparisons or check changes', () => {
    const input = data(1);
    input.baseline = null;
    input.attempts = [attempt('case0', 'next', false)];
    const result = EvalV2Result.build(input);
    expect(result.summary.comparisons).toEqual([]);
    expect(result.summary.changes).toEqual([]);
});

test('result schema and strict reader agree and survive JSON round trips', () => {
    const validate = new Ajv2020().compile(schema);
    const input = data(1);
    input.attempts = [attempt('case0', 'next', false)];
    const result = EvalV2Result.build(input);
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    expect(EvalV2Result.parse(JSON.stringify(result))).toEqual(result);
    const broken: unknown[] = [
        { ...result, spec: 3 },
        { ...result, extra: true },
        { ...result, status: 'finished' },
        { ...result, options: { ...result.options, trials: 0 } },
        { ...result, setups: [{ ...result.setups[0], digest: '/local/path' }] },
        {
            ...result,
            attempts: [{ ...result.attempts[0], reason: undefined, status: 'broken' }],
        },
        { ...result, attempts: [{ ...result.attempts[0], number: 0 }] },
        { ...result, summary: { ...result.summary, cost: { total: -1, known: 0 } } },
    ];
    for (const value of broken) {
        expect(validate(value)).toBe(false);
        expect(() => EvalV2Result.parse(JSON.stringify(value))).toThrow();
    }
    expect(() => EvalV2Result.parse(JSON.stringify({ ...result, spec: 9 }))).toThrow(
        'update'
    );
    expect(() =>
        EvalV2Result.parse(
            JSON.stringify({ ...result, options: { ...result.options, trials: 'bad' } })
        )
    ).toThrow('$.options.trials');
});

test('report is exact plain text and hostile reasons cannot change layout', () => {
    const input = data(1);
    input.attempts = [attempt('case0', 'next', true), attempt('case0', 'last', false)];
    const report = new EvalV2Report(EvalV2Result.build(input));
    expect(report.text()).toBe(
        [
            'Winner: next (early)',
            'It passed the most attempts.',
            "Early, because 1 case can't rule out luck. That takes at least 6.",
            '',
            '              Score   Passed  Cost per pass  Median time',
            'next          1 of 1  1 of 1  $0.10          1 min',
            'last (0.1.0)  0 of 1  0 of 1  no passes      1 min',
            '',
            'Now failing',
            '  nothing',
            'Fixed',
            '  case0 / builds: last 0 of 1, next 1 of 1',
            '    did not build',
            '',
            'Spent $0.40: agents $0.20, judge $0.20',
        ].join('\n')
    );
    at(at(input.attempts, 1).steps).answers = [
        {
            ...at(at(at(input.attempts, 1).steps).answers),
            reason: '\u001b[2Jbad\r\nfake\u009b31m',
        },
    ];
    const hostile = new EvalV2Report(EvalV2Result.build(input));
    for (const control of ['\u001b', '\r', '\u009b'])
        expect(hostile.text()).not.toContain(control);
    expect(hostile.text().split('\n')).toHaveLength(report.text().split('\n').length);
    expect(hostile.details({ case: 'case0' })).toContain('bad fake');
});

test('score and pass rate disagreement is explicit and case weighting decides order', () => {
    const input = data(2);
    const next = attempt('case0', 'next', false);
    at(next.steps).answers.push(
        ...Array.from({ length: 9 }, (_, index) => ({
            id: `optional${index}`,
            source: 'script' as const,
            optional: true,
            pass: true,
            evidence: [],
        }))
    );
    const last = attempt('case0', 'last', true);
    at(last.steps).answers.push(
        ...Array.from({ length: 9 }, (_, index) => ({
            id: `optional${index}`,
            source: 'script' as const,
            optional: true,
            pass: false,
            evidence: [],
        }))
    );
    input.attempts = [
        next,
        last,
        attempt('case1', 'next', false),
        attempt('case1', 'last', false),
    ];
    const result = EvalV2Result.build(input);
    expect(result.summary.comparisons[0]?.disagreement).toBe(true);
    expect(new EvalV2Report(result).text()).toContain('fewer attempts passed');
    expect(new EvalV2Report(result).details({ setup: 'next' })).toContain('optional0');
});

test('non-graded attempts have separate reasons, never failing checks', () => {
    const input = data(1);
    input.attempts = (['broken', 'ungraded', 'not_run'] as const).map(
        (status, index) => ({
            ...attempt('case0', 'next', false, index + 1),
            status,
            reason: 'not measured',
        })
    );
    const long = 'The package could not be installed. '.repeat(4).trim();
    input.attempts.push(
        ...[4, 5].map((number) => ({
            ...attempt('case0', 'next', false, number),
            status: 'broken' as const,
            reason: long,
        }))
    );
    const report = new EvalV2Report(EvalV2Result.build(input)).text();
    for (const name of ['Broken', 'Ungraded', 'Not run'])
        expect(report).toContain(name);
    expect(report).toContain('not measured');
    expect(report).toContain('case0 / next #4, case0 / next #5\n');
    expect(report.replace(/\s+/g, ' ').split(long)).toHaveLength(2);
});
