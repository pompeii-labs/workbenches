import type { EvalVerdict } from './grade.js';

export function weightedScore(
    verdicts: ReadonlyArray<Pick<EvalVerdict, 'score' | 'weight'>>
): number {
    const scale = verdicts.reduce(
        (maximum, verdict) => Math.max(maximum, verdict.weight),
        0
    );
    return (
        verdicts.reduce(
            (sum, verdict) => sum + verdict.score * (verdict.weight / scale),
            0
        ) / verdicts.reduce((sum, verdict) => sum + verdict.weight / scale, 0)
    );
}
