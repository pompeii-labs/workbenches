/** Two-sided sign flips condition on case differences, including tied cases. */
export function permutation(differences: number[]) {
    const nonzero = differences.filter((value) => value !== 0);
    const observed = Math.abs(differences.reduce((sum, value) => sum + value, 0));
    const exact = nonzero.length <= 20;
    const draws = exact ? 2 ** nonzero.length : 100000;
    const seed = 1729;
    let state = seed;
    let extreme = 0;
    for (let draw = 0; draw < draws; draw++) {
        let sum = 0;
        for (let index = 0; index < nonzero.length; index++) {
            let positive: boolean;
            if (exact) positive = (draw & (1 << index)) !== 0;
            else {
                state = (Math.imul(1664525, state) + 1013904223) >>> 0;
                positive = state >= 2147483648;
            }
            sum += (positive ? 1 : -1) * (nonzero[index] ?? 0);
        }
        if (Math.abs(sum) >= observed - 1e-12) extreme++;
    }
    return {
        // Sampled sign flips count the observed assignment so p is never zero.
        p_value: exact ? extreme / draws : (extreme + 1) / (draws + 1),
        method: exact ? ('exact' as const) : ('monte-carlo' as const),
        draws,
        ...(exact ? {} : { seed }),
    };
}

export function holm(values: number[]): number[] {
    const adjusted = new Array<number>(values.length);
    let previous = 0;
    for (const [rank, entry] of values
        .map((value, index) => ({ value, index }))
        .sort((left, right) => left.value - right.value)
        .entries()) {
        previous = Math.min(
            1,
            Math.max(previous, entry.value * (values.length - rank))
        );
        adjusted[entry.index] = previous;
    }
    return adjusted;
}

export function minimumDifferingCases(comparisons: number): number {
    let count = 1;
    while (2 ** (1 - count) * comparisons >= 0.05) count++;
    return count;
}
