import { describe, expect, test } from 'bun:test';
import { GradeResult } from './core/grade.js';

describe('grade result', () => {
    test('defaults, weights, and optional verdicts determine independent outcomes', () => {
        const grade = GradeResult.parse(
            {
                verdicts: [
                    { id: 'builds', score: 1 },
                    { id: 'quality', score: 0.25, weight: 3, required: false },
                ],
            },
            0
        );
        expect(grade.passed).toBe(true);
        expect(grade.score).toBeCloseTo(0.4375, 12);
        expect(grade.verdicts[0]?.weight).toBe(1);
        expect(GradeResult.parse(undefined, 1).passed).toBe(false);
        expect(GradeResult.parse(undefined, 0).score).toBe(1);
        expect(() =>
            GradeResult.parse(
                { verdicts: [{ id: 'optional', score: 1, required: false }] },
                0
            )
        ).toThrow('EVAL_GRADE_INVALID');
    });

    test('invalid results and a result with a failed check are infrastructure failures', () => {
        for (const result of [
            { verdicts: [] },
            { verdicts: [{ id: 'x', score: 2 }] },
            { verdicts: [{ id: 'x', score: 1, weight: 0 }] },
            { verdicts: [{ id: 'x', score: 1, note: 'x'.repeat(501) }] },
            {
                verdicts: [
                    { id: 'x', score: 1 },
                    { id: 'x', score: 1 },
                ],
            },
        ])
            expect(() => GradeResult.parse(result, 0)).toThrow();
        expect(() =>
            GradeResult.parse({ verdicts: [{ id: 'x', score: 1 }] }, 1)
        ).toThrow();
    });
});
