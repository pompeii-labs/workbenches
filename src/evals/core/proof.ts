import type { EvalCase } from './contracts.js';
import type { EvalScriptAnswer, EvalScriptGrade } from './scripts.js';

export type EvalFileSet = 'starting' | 'solution' | 'mistake';

export interface EvalProofHost {
    grade(
        entry: EvalCase,
        files: EvalFileSet,
        signal?: AbortSignal
    ): Promise<EvalScriptGrade>;
}

export interface EvalProofRow {
    case: string;
    files: EvalFileSet;
    status: 'proven' | 'refused' | 'needs the judge' | 'grading problem';
    checks: { id: string; note?: string }[];
    problems: string[];
    judge: string[];
    grade?: EvalScriptGrade;
}

/** Proves author examples with the checks enabled by the caller. */
export class EvalProof {
    constructor(
        private readonly host: EvalProofHost,
        private readonly calibrate = false
    ) {}

    async run(cases: EvalCase[], parallel: number, signal?: AbortSignal) {
        const rows: EvalProofRow[][] = new Array(cases.length);
        let cursor = 0;
        const worker = async () => {
            while (cursor < cases.length) {
                signal?.throwIfAborted();
                const index = cursor++;
                const entry = cases[index];
                if (!entry) break;
                rows[index] = await this.case(entry, signal);
            }
        };
        const workers = await Promise.allSettled(
            Array.from({ length: Math.min(cases.length, parallel) }, worker)
        );
        for (const worker of workers)
            if (worker.status === 'rejected') throw worker.reason;
        const calibration = rows.flat();
        return {
            spec: 2,
            passed: calibration.every(
                (row) => row.status !== 'refused' && row.status !== 'grading problem'
            ),
            calibration,
        };
    }

    private async case(entry: EvalCase, signal?: AbortSignal): Promise<EvalProofRow[]> {
        const step = 'steps' in entry ? entry.steps[0] : entry;
        if (!step) throw new Error(`Case ${entry.name} has no first step`);
        const sets: EvalFileSet[] = ['starting'];
        if (!('steps' in entry))
            for (const key of ['solution', 'mistake'] as const)
                if (entry[key]) sets.push(key);
        const judge = step.checks.flatMap((check) =>
            'judge' in check ? [check.id] : []
        );
        const requiredJudge = step.checks.some(
            (check) => 'judge' in check && !check.optional
        );
        const rows: EvalProofRow[] = [];
        for (const files of sets) {
            signal?.throwIfAborted();
            const row: EvalProofRow = {
                case: entry.name,
                files,
                status: 'needs the judge',
                checks: [],
                problems: [],
                judge: this.calibrate ? [] : judge,
            };
            rows.push(row);
            if (!this.calibrate && !step.checks.some((check) => 'run' in check))
                continue;
            try {
                const grade = await this.host.grade(entry, files, signal);
                signal?.throwIfAborted();
                row.grade = grade;
                if (grade.problems.length) {
                    row.status = 'grading problem';
                    row.problems = grade.problems.map((problem) => problem.message);
                    continue;
                }
                const required = grade.answers.filter((answer) => !answer.optional);
                const failed = required.filter((answer) => !answer.pass);
                row.checks = this.evidence(files === 'solution' ? failed : required);
                if (files === 'solution')
                    row.status = failed.length ? 'refused' : 'proven';
                else if (failed.length) {
                    row.status = 'proven';
                    row.checks = this.evidence(failed);
                } else
                    row.status =
                        requiredJudge && !this.calibrate
                            ? 'needs the judge'
                            : 'refused';
            } catch (error) {
                if (signal?.aborted) throw error;
                row.status = 'grading problem';
                row.problems.push(
                    error instanceof Error ? error.message : String(error)
                );
            }
        }
        return rows;
    }

    private evidence(answers: EvalScriptAnswer[]) {
        return answers.map((answer) => ({
            id: answer.id,
            note:
                answer.note ??
                answer.output
                    .split(/\r?\n/)
                    .filter((line) => line.trim())
                    .at(-1) ??
                (answer.pass ? 'Passed' : 'Failed'),
        }));
    }
}
