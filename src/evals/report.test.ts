import { expect, test } from 'bun:test';
import { EvalReport } from './core/report.js';
import type { EvalTrial } from './core/result.js';

export function trial(
    arm: 'workbench' | 'plain',
    passed: boolean,
    name = 'greeting',
    model = 'example/model'
): EvalTrial {
    return {
        case: name,
        split: 'train',
        arm,
        model,
        trial: 1,
        passed,
        score: passed ? 1 : 0,
        verdicts: [{ id: 'check', score: passed ? 1 : 0, weight: 1, required: true }],
        agent_cost: 0.1,
        judge_cost: 0,
        tokens: {
            input: 100,
            cache_read: 0,
            cache_write: 0,
            output: 20,
            reasoning: 0,
            judge_input: 0,
            judge_output: 0,
        },
        wall_time_ms: 1000,
        final_response_length: 10,
    };
}

test('Wilson and cost include failed work and infrastructure spend, but medians and rates exclude infrastructure', () => {
    const base = trial('workbench', true);
    const report = new EvalReport([
        { ...base, agent_cost: 0.1, judge_cost: 0.05 },
        {
            ...trial('workbench', false),
            trial: 2,
            agent_cost: 0.4,
            judge_cost: 0.1,
            wall_time_ms: 3000,
            tokens: {
                input: 300,
                cache_read: 0,
                cache_write: 0,
                output: 60,
                reasoning: 0,
                judge_input: 0,
                judge_output: 0,
            },
        },
        {
            ...base,
            trial: 3,
            passed: null,
            score: null,
            verdicts: [],
            agent_cost: 0.35,
            wall_time_ms: 999999,
            infra_failure: { phase: 'runtime', message: 'Unavailable' },
        },
    ]).summarize().arms.workbench;
    expect(report.cost_per_pass).toBeCloseTo(1);
    expect(report.n).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.mean_score).toBe(0.5);
    expect(report.median_wall_time_ms).toBe(2000);
    expect(report.median_input_tokens).toBe(200);
    expect(report.median_output_tokens).toBe(40);
    expect(report.infra_failures).toBe(1);
    expect(report.pass_interval[0]).toBeCloseTo(0.094531, 5);
    expect(report.pass_interval[1]).toBeCloseTo(0.905469, 5);
    const named = new EvalReport([
        {
            ...base,
            verdicts: [{ id: '__proto__', score: 1, weight: 1, required: true }],
        },
    ]).summarize().arms.workbench.verdicts;
    expect(Object.hasOwn(named, '__proto__')).toBe(true);
});

test('pairs case rates independently for each plain model and adjusts across comparisons', () => {
    const rows = Array.from({ length: 7 }, (_, index) => [
        trial('workbench', true, `case-${index}`),
        trial('plain', false, `case-${index}`, 'example/weak'),
        trial('plain', index !== 0, `case-${index}`, 'example/tied'),
    ]).flat();
    const report = new EvalReport(rows).summarize();
    expect(report.comparisons[0]).toMatchObject({
        model: 'example/weak',
        cases: 7,
        differing_cases: 7,
        difference: 1,
        p_value: 0.015625,
        p_adjusted: 0.03125,
        significant: true,
        method: 'exact',
        minimum_differing_cases: 7,
    });
    expect(report.comparisons[1]).toMatchObject({
        cases: 7,
        differing_cases: 1,
        p_value: 1,
        p_adjusted: 1,
        significant: false,
    });
    expect(new EvalReport(rows).summarize()).toEqual(report);
    expect(report.cases[0]).not.toHaveProperty('plain_beats_workbench');
    const reversed = new EvalReport(
        rows.map((entry) => ({
            ...entry,
            passed: !entry.passed,
            score: 1 - (entry.score ?? 0),
        }))
    ).summarize();
    expect(reversed.comparisons[0]?.difference).toBe(-1);
    expect(reversed.comparisons[0]?.significant).toBe(true);
});

test('repeated trials change case rates, not the number of pairs; ungraded and unpaired cases are excluded', () => {
    const rows = [
        trial('workbench', true),
        { ...trial('workbench', false), trial: 2 },
        trial('plain', false),
        trial('plain', true, 'unpaired'),
        {
            ...trial('workbench', true, 'ungraded'),
            passed: null,
            score: null,
            infra_failure: { phase: 'judge' as const, message: 'failed' },
        },
        trial('plain', true, 'ungraded'),
    ];
    expect(new EvalReport(rows).summarize().comparisons[0]).toMatchObject({
        cases: 1,
        difference: 0.5,
        p_value: 1,
        significant: false,
    });
    expect(new EvalReport([trial('workbench', true)]).summarize().comparisons).toEqual(
        []
    );
    expect(new EvalReport([]).summarize().arms.workbench).toMatchObject({
        n: 0,
        mean_score: null,
        pass_interval: [0, 1],
        cost_per_pass: null,
    });
});
