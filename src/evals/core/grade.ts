import { WorkbenchError } from './error.js';
import { weightedScore } from './score.js';

export interface EvalVerdict {
    id: string;
    score: number;
    weight: number;
    required: boolean;
    note?: string;
}

/** A validated script grade, optionally extended by non-required judge verdicts. */
export class GradeResult {
    private constructor(readonly verdicts: EvalVerdict[]) {}

    static parse(value: unknown, exitCode: number): GradeResult {
        if (value === undefined) {
            return new GradeResult([
                {
                    id: 'check',
                    score: exitCode === 0 ? 1 : 0,
                    weight: 1,
                    required: true,
                },
            ]);
        }
        if (exitCode !== 0)
            throw new WorkbenchError(
                'EVAL_CHECK_FAILED',
                'Check wrote a result but exited non-zero'
            );
        const verdicts = GradeResult.validate(value);
        if (!verdicts.some((verdict) => verdict.required))
            throw new WorkbenchError(
                'EVAL_GRADE_INVALID',
                'A script grade must contain a required verdict'
            );
        return new GradeResult(verdicts);
    }

    private static validate(value: unknown): EvalVerdict[] {
        if (
            !record(value) ||
            Object.keys(value).some((key) => key !== 'verdicts') ||
            !Array.isArray(value.verdicts) ||
            value.verdicts.length === 0
        ) {
            throw new WorkbenchError(
                'EVAL_GRADE_INVALID',
                'Expected a nonempty verdicts array'
            );
        }
        const verdicts: EvalVerdict[] = [];
        const ids = new Set<string>();
        for (const entry of value.verdicts) {
            if (
                !record(entry) ||
                Object.keys(entry).some(
                    (key) =>
                        !['id', 'score', 'weight', 'required', 'note'].includes(key)
                ) ||
                typeof entry.id !== 'string' ||
                !entry.id.trim() ||
                ids.has(entry.id) ||
                typeof entry.score !== 'number' ||
                !Number.isFinite(entry.score) ||
                entry.score < 0 ||
                entry.score > 1 ||
                (entry.weight !== undefined &&
                    (typeof entry.weight !== 'number' ||
                        !Number.isFinite(entry.weight) ||
                        entry.weight <= 0)) ||
                (entry.required !== undefined && typeof entry.required !== 'boolean') ||
                (entry.note !== undefined &&
                    (typeof entry.note !== 'string' || [...entry.note].length > 500))
            ) {
                throw new WorkbenchError(
                    'EVAL_GRADE_INVALID',
                    'Invalid or duplicate verdict'
                );
            }
            ids.add(entry.id);
            verdicts.push({
                id: entry.id,
                score: entry.score,
                weight: typeof entry.weight === 'number' ? entry.weight : 1,
                required: entry.required !== false,
                ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
            });
        }
        return verdicts;
    }

    withJudge(verdicts: EvalVerdict[]): GradeResult {
        verdicts = GradeResult.validate({ verdicts });
        const ids = new Set(this.verdicts.map((verdict) => verdict.id));
        for (const verdict of verdicts) {
            if (ids.has(verdict.id))
                throw new WorkbenchError(
                    'EVAL_GRADE_INVALID',
                    `Duplicate judge verdict: ${verdict.id}`
                );
            ids.add(verdict.id);
        }
        return new GradeResult([
            ...this.verdicts,
            ...verdicts.map((verdict) => ({ ...verdict, required: false })),
        ]);
    }

    get passed(): boolean {
        return this.verdicts.every(
            (verdict) => !verdict.required || verdict.score === 1
        );
    }

    get score(): number {
        return weightedScore(this.verdicts);
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
