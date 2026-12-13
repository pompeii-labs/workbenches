import type { EvalV2Case } from './contracts.js';
import type { EvalV2ScriptAnswer, EvalV2ScriptGrade } from './scripts.js';

export type EvalV2FileSet = 'starting' | 'solution' | 'mistake';

export interface EvalV2ProofHost {
    grade(
        entry: EvalV2Case,
        files: EvalV2FileSet,
        signal?: AbortSignal
    ): Promise<EvalV2ScriptGrade>;
}

export interface EvalV2ProofRow {
    case: string;
    files: EvalV2FileSet;
    status: 'proven' | 'refused' | 'needs the judge' | 'grading problem';
    checks: { id: string; note?: string }[];
    problems: string[];
    judge: string[];
    grade?: EvalV2ScriptGrade;
}

/** Proves author examples with the checks enabled by the caller. */
export class EvalV2Proof {
    constructor(
        private readonly host: EvalV2ProofHost,
        private readonly calibrate = false
    ) {}

    async run(cases: EvalV2Case[], parallel: number, signal?: AbortSignal) {
        const rows: EvalV2ProofRow[][] = new Array(cases.length);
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

    private async case(
        entry: EvalV2Case,
        signal?: AbortSignal
    ): Promise<EvalV2ProofRow[]> {
        const step = 'steps' in entry ? entry.steps[0] : entry;
        if (!step) throw new Error(`Case ${entry.name} has no first step`);
        const sets: EvalV2FileSet[] = ['starting'];
        if (!('steps' in entry))
            for (const key of ['solution', 'mistake'] as const)
                if (entry[key]) sets.push(key);
        const judge = step.checks.flatMap((check) =>
            'judge' in check ? [check.id] : []
        );
        const requiredJudge = step.checks.some(
            (check) => 'judge' in check && !check.optional
        );
        const rows: EvalV2ProofRow[] = [];
        for (const files of sets) {
            signal?.throwIfAborted();
            const row: EvalV2ProofRow = {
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

    private evidence(answers: EvalV2ScriptAnswer[]) {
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
