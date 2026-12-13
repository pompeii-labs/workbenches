import type { EvalV2ProofRow } from '../core/v2/proof.js';

/** What a person reads after proving: each case, its example files, and why each one counts. */
export class EvalV2ProofText {
    constructor(private readonly rows: EvalV2ProofRow[]) {}

    text(): string {
        const cases = new Map<string, EvalV2ProofRow[]>();
        for (const row of this.rows)
            cases.set(row.case, [...(cases.get(row.case) ?? []), row]);
        return [...cases].map(([name, rows]) => this.entry(name, rows)).join('\n\n');
    }

    private entry(name: string, rows: EvalV2ProofRow[]): string {
        const judge = rows[0]?.judge ?? [];
        return [
            name,
            ...rows.flatMap((row) => [
                `  ${row.files.padEnd(10)}${row.status}${this.reason(row)}`,
                ...this.problems(row),
            ]),
            ...(judge.length
                ? [`  not tried here, for the judge: ${judge.join(', ')}`]
                : []),
        ].join('\n');
    }

    private reason(row: EvalV2ProofRow): string {
        if (!row.grade || row.status === 'grading problem') return '';
        const failed = row.grade.answers.filter(
            (answer) => !answer.optional && !answer.pass
        );
        if (!failed.length)
            return `, passes every script check${row.files !== 'solution' && row.status === 'refused' ? ' and must fail at least one' : ''}`;
        const notes = new Map(row.checks.map((check) => [check.id, check.note]));
        return `, fails ${failed.map(({ id }) => `${id}${notes.get(id) ? `: ${notes.get(id)}` : ''}`).join('; ')}`;
    }

    private problems(row: EvalV2ProofRow): string[] {
        if (!row.grade) return row.problems.map((problem) => `    ${problem}`);
        return row.grade.problems.flatMap((problem) => [
            `    ${problem.message}`,
            ...problem.output
                .split(/\r?\n/)
                .filter((line) => line.trim())
                .slice(-5)
                .map((line) => `    | ${line}`),
        ]);
    }
}
