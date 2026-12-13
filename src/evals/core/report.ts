import type { EvalTrial } from './result.js';
import { holm, minimumDifferingCases, permutation } from './statistics.js';

export interface EvalStatistics {
    cost_unknown?: true;
    passed: number;
    n: number;
    pass_interval: [number, number];
    mean_score: number | null;
    /** Costs sum what runners reported; `unpriced_trials` counts trials with no reported cost. */
    total_cost: number;
    agent_cost: number;
    judge_cost: number;
    unpriced_trials: number;
    /** Null when nothing passed or a trial's cost is unknown. */
    cost_per_pass: number | null;
    median_wall_time_ms: number | null;
    median_input_tokens: number | null;
    median_output_tokens: number | null;
    median_judge_input_tokens: number | null;
    median_judge_output_tokens: number | null;
    infra_failures: number;
    verdicts: Record<string, number>;
}

/** Report arithmetic consumes only recorded trials, never execution dependencies. */
export class EvalReport {
    constructor(
        private readonly trials: EvalTrial[],
        private readonly models?: string[]
    ) {}

    summarize() {
        const models = this.models ?? [
            ...new Set(
                this.trials
                    .filter((entry) => entry.arm === 'plain')
                    .map((entry) => entry.model)
            ),
        ];
        const statistics = (rows: EvalTrial[]) => ({
            workbench: this.statistics(
                rows.filter((entry) => entry.arm === 'workbench')
            ),
            plain: models.map((model) => ({
                model,
                ...this.statistics(
                    rows.filter(
                        (entry) => entry.arm === 'plain' && entry.model === model
                    )
                ),
            })),
        });
        const arms = statistics(this.trials);
        const cases = [...new Set(this.trials.map((entry) => entry.case))]
            .toSorted()
            .map((name) => {
                const rows = this.trials.filter((entry) => entry.case === name);
                return { case: name, split: rows[0]?.split, ...statistics(rows) };
            });
        const comparisons = models.map((model) => {
            const differences = cases.flatMap((entry) => {
                const plain = entry.plain.find((arm) => arm.model === model);
                return entry.workbench.n && plain?.n
                    ? [
                          entry.workbench.passed / entry.workbench.n -
                              plain.passed / plain.n,
                      ]
                    : [];
            });
            return {
                model,
                cases: differences.length,
                differing_cases: differences.filter((value) => value !== 0).length,
                difference: differences.length ? mean(differences) : 0,
                ...permutation(differences),
                minimum_differing_cases: minimumDifferingCases(models.length),
            };
        });
        const adjusted = holm(comparisons.map((entry) => entry.p_value));
        return {
            arms,
            cases,
            comparisons: comparisons.map((entry, index) => ({
                ...entry,
                p_adjusted: adjusted[index] ?? 1,
                significant: (adjusted[index] ?? 1) < 0.05,
            })),
        };
    }

    private statistics(rows: EvalTrial[]): EvalStatistics {
        const graded = rows.filter(
            (entry) =>
                !entry.infra_failure && entry.passed !== null && entry.score !== null
        );
        const n = graded.length;
        const passed = graded.filter((entry) => entry.passed).length;
        const agent = rows.reduce((sum, entry) => sum + (entry.agent_cost ?? 0), 0);
        const judge = rows.reduce((sum, entry) => sum + (entry.judge_cost ?? 0), 0);
        const unpriced = rows.filter(
            (entry) => entry.agent_cost === null || entry.judge_cost === null
        ).length;
        const verdicts = new Map<string, number>();
        for (const id of new Set(
            graded.flatMap((entry) => entry.verdicts.map((verdict) => verdict.id))
        )) {
            verdicts.set(
                id,
                mean(
                    graded.flatMap((entry) =>
                        entry.verdicts
                            .filter((verdict) => verdict.id === id)
                            .map((verdict) => verdict.score)
                    )
                )
            );
        }
        return {
            passed,
            n,
            pass_interval: this.wilson(passed, n),
            mean_score: n ? mean(graded.map((entry) => entry.score ?? 0)) : null,
            total_cost: agent + judge,
            ...(rows.some((entry) => entry.cost_unknown) ? { cost_unknown: true } : {}),
            agent_cost: agent,
            judge_cost: judge,
            unpriced_trials: unpriced,
            cost_per_pass: passed && !unpriced ? (agent + judge) / passed : null,
            median_wall_time_ms: median(graded.map((entry) => entry.wall_time_ms)),
            median_input_tokens: median(graded.map((entry) => entry.tokens.input)),
            median_output_tokens: median(graded.map((entry) => entry.tokens.output)),
            median_judge_input_tokens: median(
                graded.map((entry) => entry.tokens.judge_input)
            ),
            median_judge_output_tokens: median(
                graded.map((entry) => entry.tokens.judge_output)
            ),
            infra_failures: rows.length - n,
            verdicts: Object.fromEntries(verdicts),
        };
    }

    private wilson(k: number, n: number): [number, number] {
        if (!n) return [0, 1];
        const z = 1.959963984540054;
        const p = k / n;
        const divisor = 1 + (z * z) / n;
        const center = (p + (z * z) / (2 * n)) / divisor;
        const margin =
            (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / divisor;
        return [Math.max(0, center - margin), Math.min(1, center + margin)];
    }
}

function mean(values: number[]): number {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function median(values: number[]): number | null {
    if (!values.length) return null;
    const sorted = values.toSorted((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
        ? (sorted[middle] ?? null)
        : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}
