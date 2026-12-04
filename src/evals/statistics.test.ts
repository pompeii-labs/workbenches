import { expect, test } from 'bun:test';
import { holm, minimumDifferingCases, permutation } from './core/statistics.js';

test.each([
    [[0, 1, 0, 0], 1],
    [[1, 1, 1, 1], 0.125],
    [[1, 1, 1, 1, 1, 1], 0.03125],
] as const)('exact paired permutation for %j', (values, expected) => {
    expect(permutation([...values]).p_value).toBe(expected);
});

test('Holm restores input order and uses a running maximum', () => {
    expect(holm([0.01, 0.04, 0.03])).toEqual([0.03, 0.06, 0.06]);
    expect(minimumDifferingCases(1)).toBe(6);
    expect(minimumDifferingCases(2)).toBe(7);
});

test('Monte Carlo is seeded and records its draws', () => {
    const values = Array.from({ length: 21 }, (_, index) => index + 1);
    expect(permutation(values)).toEqual(permutation(values));
    expect(permutation(values)).toMatchObject({
        method: 'monte-carlo',
        draws: 100000,
        seed: 1729,
    });
});
