import { EvalV2ComparisonTest } from './comparison.js';
import type {
    EvalV2Charge,
    EvalV2ResultAttempt,
    EvalV2ResultData,
    EvalV2SetupSummary,
    EvalV2Sum,
    EvalV2Summary,
} from './resulttypes.js';
import { EvalV2WinnerPick } from './winner.js';

/** Computes the stored numbers once, without clocks, execution or storage. */
export class EvalV2SummaryBuilder {
    constructor(private readonly data: EvalV2ResultData) {}

    build(): EvalV2Summary {
        const attempts = this.data.attempts.map((row) => ({
            case: row.case,
            setup: row.setup,
            number: row.number,
            ...this.grade(row),
        }));
        const cases = this.data.cases.map((entry) => ({
            case: entry.name,
            setups: this.data.setups.map(({ name }) => {
                const rows = attempts.filter(
                    (row) =>
                        row.case === entry.name &&
                        row.setup === name &&
                        row.score !== null
                );
                return {
                    setup: name,
                    score: this.mean(
                        rows.flatMap((row) => (row.score === null ? [] : [row.score]))
                    ),
                    graded: rows.length,
                    passed: rows.filter((row) => row.passed).length,
                };
            }),
        }));
        const setups: EvalV2SetupSummary[] = this.data.setups.map(({ name }) => {
            const rows = this.data.attempts.filter((row) => row.setup === name);
            const graded = rows.filter((row) => row.status === 'graded');
            const answers = graded.flatMap((row) =>
                row.steps.flatMap((step) => step.answers)
            );
            const passed = graded.filter((row) => this.grade(row).passed).length;
            const spend = this.spend(rows);
            const agent = spend.agent_cost.total;
            const estimate = spend.agent_estimate.total;
            return {
                setup: name,
                score: this.mean(
                    cases.flatMap((entry) =>
                        entry.setups.flatMap((row) =>
                            row.setup === name && row.score !== null ? [row.score] : []
                        )
                    )
                ),
                graded: graded.length,
                passed,
                yes: answers.filter((answer) => answer.pass).length,
                checks: answers.length,
                ...spend,
                cost_per_pass:
                    passed && agent !== null && estimate !== null
                        ? (agent + estimate) / passed
                        : null,
                median_time_ms: this.median(
                    graded.map((row) =>
                        row.steps.reduce((sum, step) => sum + step.time_ms, 0)
                    )
                ),
            };
        });
        const checks: EvalV2Summary['checks'] = this.data.cases.flatMap((entry) =>
            entry.steps.flatMap((step, index) =>
                step.checks.map((check) => ({
                    case: entry.name,
                    step: index + 1,
                    id: check.id,
                    setups: this.data.setups.map(({ name }) => {
                        const rows = this.data.attempts.filter(
                            (row) =>
                                row.case === entry.name &&
                                row.setup === name &&
                                row.status === 'graded'
                        );
                        return {
                            setup: name,
                            graded: rows.length,
                            passed: rows.filter((row) =>
                                row.steps[index]?.answers.some(
                                    (answer) => answer.id === check.id && answer.pass
                                )
                            ).length,
                        };
                    }),
                }))
            )
        );
        const changes: EvalV2Summary['changes'] = [];
        if (this.data.baseline !== null) {
            for (const check of checks) {
                const previous = check.setups.find(
                    (row) => row.setup === this.data.baseline
                );
                if (!previous?.graded) continue;
                for (const current of check.setups) {
                    if (current.setup === this.data.baseline || !current.graded)
                        continue;
                    const delta =
                        current.passed / current.graded -
                        previous.passed / previous.graded;
                    if (!delta) continue;
                    const failing = delta < 0 ? current.setup : this.data.baseline;
                    const answer = this.data.attempts
                        .filter(
                            (row) =>
                                row.case === check.case &&
                                row.setup === failing &&
                                row.status === 'graded'
                        )
                        .flatMap((row) => row.steps[check.step - 1]?.answers ?? [])
                        .find((row) => row.id === check.id && !row.pass);
                    changes.push({
                        case: check.case,
                        step: check.step,
                        id: check.id,
                        setup: current.setup,
                        kind: delta < 0 ? 'now_failing' : 'fixed',
                        reason: answer?.reason ?? answer?.note ?? null,
                    });
                }
            }
        }
        const byScore = [...setups]
            .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
            .map((row) => row.setup);
        const byCount = [...setups]
            .sort((a, b) => b.yes - a.yes)
            .map((row) => row.setup);
        const spend = this.spend(this.data.attempts);
        return {
            winner: new EvalV2WinnerPick(this.data, cases, setups).run(),
            attempts,
            setups,
            cases,
            checks,
            changes,
            comparisons: new EvalV2ComparisonTest(this.data, cases, setups).run(),
            cost: spend.cost,
            agent_cost: spend.agent_cost,
            judge_cost: spend.judge_cost,
            count_order_differs: byScore.some((name, index) => name !== byCount[index]),
        };
    }

    private grade(row: EvalV2ResultAttempt) {
        if (row.status !== 'graded') return { score: null, passed: null };
        const answers = row.steps.flatMap((step) => step.answers);
        return {
            score: answers.length
                ? answers.filter((answer) => answer.pass).length / answers.length
                : 0,
            passed: answers.every((answer) => answer.optional || answer.pass),
        };
    }

    private spend(rows: EvalV2ResultAttempt[]) {
        const steps = rows.flatMap((row) => row.steps);
        const agents = steps.map((step) => step.agent);
        const judges = steps.map((step) => step.judge);
        const agent_cost = this.sum(agents.map((charge) => this.cost(charge)));
        const judge_cost = this.sum(judges.map((charge) => this.cost(charge)));
        return {
            agent_cost,
            judge_cost,
            cost: {
                total:
                    agent_cost.total === null || judge_cost.total === null
                        ? null
                        : agent_cost.total + judge_cost.total,
                known: agent_cost.known + judge_cost.known,
            },
            agent_estimate: this.sum(
                agents
                    .filter((charge) => charge.billing === 'subscription')
                    .map((charge) => charge.estimate)
            ),
            judge_estimate: this.sum(
                judges
                    .filter((charge) => charge.billing === 'subscription')
                    .map((charge) => charge.estimate)
            ),
            subscription: [...agents, ...judges].some(
                (charge) => charge.billing === 'subscription'
            ),
        };
    }

    private cost(charge: EvalV2Charge): number | null {
        return charge.billing === 'api' ? charge.cost : 0;
    }

    private sum(values: (number | null)[]): EvalV2Sum {
        const known = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
        return { total: values.includes(null) ? null : known, known };
    }

    private mean(values: number[]): number | null {
        return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    }

    private median(values: number[]): number | null {
        if (!values.length) return null;
        values.sort((a, b) => a - b);
        const middle = Math.floor(values.length / 2);
        return values.length % 2
            ? (values[middle] ?? null)
            : ((values[middle - 1] ?? 0) + (values[middle] ?? 0)) / 2;
    }
}
