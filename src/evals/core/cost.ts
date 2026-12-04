/** Adds two costs. One that was not reported leaves the sum unknown. */
export function addCost(left: number | null, right: number | null): number | null {
    return left === null || right === null ? null : left + right;
}
