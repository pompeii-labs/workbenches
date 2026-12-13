import { holm, minimumDifferingCases, permutation } from '../statistics.js';
import type {
    EvalV2Comparison,
    EvalV2ResultData,
    EvalV2Summary,
} from './resulttypes.js';

/** Owns paired score tests and the family of baseline comparisons. */
export class EvalV2ComparisonTest {
    constructor(
        private readonly data: EvalV2ResultData,
        private readonly cases: EvalV2Summary['cases'],
        private readonly setups: EvalV2Summary['setups']
    ) {}

    run(): EvalV2Comparison[] {
        const baseline = this.data.baseline;
        if (baseline === null) return [];
        const names = this.data.setups
            .map((entry) => entry.name)
            .filter((name) => name !== baseline);
        const minimum = minimumDifferingCases(names.length);
        const rows = names.map((setup) => {
            const differences: number[] = [];
            const omitted: string[] = [];
            for (const entry of this.cases) {
                const left = entry.setups.find((row) => row.setup === setup)?.score;
                const right = entry.setups.find((row) => row.setup === baseline)?.score;
                if (left == null || right == null) omitted.push(entry.case);
                else differences.push(left - right);
            }
            const up = differences.filter((value) => value > 0).length;
            const down = differences.filter((value) => value < 0).length;
            const difference = differences.length
                ? differences.reduce((a, b) => a + b, 0) / differences.length
                : 0;
            const current = this.setups.find((row) => row.setup === setup);
            const previous = this.setups.find((row) => row.setup === baseline);
            const rate = (row: typeof current) =>
                row?.graded ? row.passed / row.graded : 0;
            return {
                setup,
                baseline,
                paired_cases: differences.length,
                omitted_cases: omitted,
                up,
                down,
                stayed: differences.length - up - down,
                difference,
                ...permutation(differences),
                minimum_changed_cases: minimum,
                disagreement: difference * (rate(current) - rate(previous)) < 0,
            };
        });
        const adjusted = holm(rows.map((row) => row.p_value));
        return rows.map((row, index) => {
            const adjusted_p = adjusted[index] ?? 1;
            const changed = row.up + row.down;
            return {
                ...row,
                adjusted_p,
                verdict:
                    adjusted_p < 0.05
                        ? row.difference > 0
                            ? 'better'
                            : 'worse'
                        : 'unclear',
                reason:
                    changed < minimum
                        ? `${changed} changed cases; at least ${minimum} are needed to settle this.`
                        : adjusted_p >= 0.05
                          ? 'The paired score test does not settle this comparison.'
                          : null,
            };
        });
    }
}
