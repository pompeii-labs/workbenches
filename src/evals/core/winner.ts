import type { EvalResultData, EvalSummary, EvalWinner } from './resulttypes.js';
import { minimumDifferingCases, permutation } from './statistics.js';

type Setup = EvalSummary['setups'][number];
type Measure = 'passes' | 'score' | 'cost' | 'time';

/** Picks the best setup: correctness first, then the agent's price, then speed. */
export class EvalWinnerPick {
    /** Prices this close to the cheapest count as the same. */
    private static readonly samePrice = 1.1;

    constructor(
        private readonly data: Pick<EvalResultData, 'attempts'>,
        private readonly cases: EvalSummary['cases'],
        private readonly setups: EvalSummary['setups']
    ) {}

    /** How many cases must differ before a win among this many setups is settled. */
    static minimumCases(setups: number): number {
        return minimumDifferingCases((setups * (setups - 1)) / 2);
    }

    run(): EvalWinner {
        if (this.setups.length < 2) return this.none('one_setup');
        if (!this.setups.some((setup) => setup.passed)) return this.none('no_passes');
        if (!this.sameCases()) return this.none('different_cases');
        const lost = new Map<string, Measure>();
        let left = this.setups;
        let reason: Measure = 'passes';
        for (const measure of ['passes', 'score', 'cost', 'time'] as const) {
            const values = left.map((setup) => this.overall(setup, measure));
            if (measure === 'cost' && values.includes(null))
                return this.none('unknown_cost');
            const best = Math.min(...values.map((value) => value ?? Infinity));
            const limit =
                measure === 'cost' ? best * EvalWinnerPick.samePrice : best + 1e-9;
            const kept = left.filter(
                (_, index) => (values[index] ?? Infinity) <= limit
            );
            for (const setup of left)
                if (!kept.includes(setup)) lost.set(setup.setup, measure);
            if (kept.length < left.length) reason = measure;
            left = kept;
            if (left.length === 1) break;
        }
        const winner = left.length === 1 ? left[0]?.setup : undefined;
        if (winner === undefined) return this.none('tie');
        return {
            setup: winner,
            reason,
            early: [...lost].some(
                ([setup, measure]) => !this.settled(winner, setup, measure)
            ),
        };
    }

    private none(reason: EvalWinner['reason']): EvalWinner {
        return { setup: null, reason, early: false };
    }

    private sameCases(): boolean {
        return this.cases.every(
            ({ setups }) =>
                setups.every((row) => row.graded) || setups.every((row) => !row.graded)
        );
    }

    /** Every measure reads lower is better. */
    private overall(setup: Setup, measure: Measure): number | null {
        if (measure === 'cost') return setup.cost_per_pass;
        if (measure === 'time') return setup.median_time_ms;
        const values = this.cases.flatMap((entry) => {
            const value = this.inCase(entry, setup.setup, measure);
            return value === null ? [] : [value];
        });
        return values.reduce((sum, value) => sum + value, 0) / values.length;
    }

    private inCase(
        entry: EvalSummary['cases'][number],
        setup: string,
        measure: Measure
    ): number | null {
        const row = entry.setups.find((row) => row.setup === setup);
        if (!row?.graded) return null;
        if (measure === 'passes') return -row.passed / row.graded;
        if (measure === 'score') return -(row.score ?? 0);
        const steps = this.data.attempts
            .filter(
                (attempt) =>
                    attempt.case === entry.case &&
                    attempt.setup === setup &&
                    (measure === 'cost' || attempt.status === 'graded')
            )
            .flatMap((attempt) => attempt.steps);
        const total = steps.reduce(
            (sum, { agent, time_ms }) =>
                sum +
                (measure === 'time'
                    ? time_ms
                    : ((agent.billing === 'subscription'
                          ? agent.estimate
                          : agent.cost) ?? 0)),
            0
        );
        return total / row.graded;
    }

    /** Tests the measure that beat this setup, counting every pair it was picked from. */
    private settled(winner: string, loser: string, measure: Measure): boolean {
        const differences = this.cases.flatMap((entry) => {
            const left = this.inCase(entry, winner, measure);
            const right = this.inCase(entry, loser, measure);
            return left === null || right === null ? [] : [right - left];
        });
        const pairs = (this.setups.length * (this.setups.length - 1)) / 2;
        return (
            differences.reduce((sum, value) => sum + value, 0) > 0 &&
            permutation(differences).p_value * pairs < 0.05
        );
    }
}
