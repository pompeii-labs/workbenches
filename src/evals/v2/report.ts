import { stripVTControlCharacters } from 'node:util';
import type {
    EvalV2ResultDocument,
    EvalV2SetupSummary,
    EvalV2Sum,
} from '../core/v2/resulttypes.js';

/** Presents only the recorded document, never a runtime or native payload. */
export class EvalV2Report {
    constructor(private readonly document: EvalV2ResultDocument) {}

    text(): string {
        const { summary } = this.document;
        const lines: string[] = [];
        for (const comparison of summary.comparisons) {
            const verdict =
                comparison.verdict === 'unclear'
                    ? "can't tell yet"
                    : comparison.verdict;
            lines.push(
                ...this.wrap(
                    `${this.label(comparison.setup)} against ${this.label(comparison.baseline)}: ${verdict}`
                )
            );
            if (comparison.reason) {
                const changed = comparison.up + comparison.down;
                lines.push(
                    ...this.wrap(
                        changed < comparison.minimum_changed_cases
                            ? `${changed} changed ${changed === 1 ? 'case' : 'cases'}; at least ${comparison.minimum_changed_cases} are needed to settle this.`
                            : comparison.reason
                    )
                );
            }
            if (comparison.omitted_cases.length)
                lines.push(
                    ...this.wrap(`Left out: ${comparison.omitted_cases.join(', ')}`)
                );
            if (comparison.disagreement)
                lines.push(
                    ...this.wrap(
                        comparison.difference > 0
                            ? 'The score went up, but fewer attempts passed.'
                            : 'The score went down, but more attempts passed.'
                    )
                );
        }
        if (!this.document.baseline)
            lines.push('No baseline, so no verdict or changed-check lists.');
        lines.push('', ...this.table());
        if (summary.count_order_differs)
            lines.push(
                ...this.wrap(
                    'Average case score decides the order, not the total yes answers shown here.'
                )
            );
        if (this.document.baseline) {
            for (const [kind, heading] of [
                ['now_failing', 'Now failing'],
                ['fixed', 'Fixed'],
            ] as const) {
                lines.push(...(kind === 'now_failing' ? ['', heading] : [heading]));
                const changes = summary.changes.filter((row) => row.kind === kind);
                if (!changes.length) lines.push('  nothing');
                for (const change of changes) {
                    const check = summary.checks.find(
                        (row) =>
                            row.case === change.case &&
                            row.step === change.step &&
                            row.id === change.id
                    );
                    const baseline = check?.setups.find(
                        (row) => row.setup === this.document.baseline
                    );
                    const current = check?.setups.find(
                        (row) => row.setup === change.setup
                    );
                    const multiple =
                        (this.document.cases.find((row) => row.name === change.case)
                            ?.steps.length ?? 0) > 1;
                    lines.push(
                        ...this.wrap(
                            `  ${change.case}${multiple ? ` / step ${change.step}` : ''} / ${change.id}: ${this.document.baseline} ${baseline?.passed ?? 0} of ${baseline?.graded ?? 0}, ${change.setup} ${current?.passed ?? 0} of ${current?.graded ?? 0}`
                        )
                    );
                    lines.push(
                        `    ${this.oneLine(change.reason ?? 'No reason recorded.', 76)}`
                    );
                }
            }
        }
        for (const [status, heading] of [
            ['broken', 'Broken'],
            ['ungraded', 'Ungraded'],
            ['not_run', 'Not run'],
        ] as const) {
            const rows = this.document.attempts.filter((row) => row.status === status);
            if (!rows.length) continue;
            lines.push('', heading);
            for (const row of rows)
                lines.push(
                    `  ${this.oneLine(`${row.case} / ${row.setup} #${row.number}: ${row.reason}`, 78)}`
                );
        }
        lines.push(
            '',
            ...this.wrap(
                `Spent ${this.money(summary.cost)}: agents ${this.money(summary.agent_cost)}, judge ${this.money(summary.judge_cost)}`
            )
        );
        if (summary.setups.some((row) => row.subscription))
            lines.push(
                ...this.wrap(
                    'Subscription charges are not per-call spend. API-price estimates are not bills.'
                )
            );
        return lines.join('\n');
    }

    details(selection: { case?: string; setup?: string }): string {
        const lines: string[] = [];
        for (const row of this.document.attempts) {
            if (selection.case && row.case !== selection.case) continue;
            if (selection.setup && row.setup !== selection.setup) continue;
            lines.push(
                this.oneLine(`${row.case} / ${row.setup} #${row.number}: ${row.status}`)
            );
            if (row.reason) lines.push(...this.wrap(`  ${this.oneLine(row.reason)}`));
            for (const [index, step] of row.steps.entries()) {
                lines.push(
                    ...this.wrap(`  Step ${index + 1}: ${this.oneLine(step.ended)}`)
                );
                for (const answer of step.answers) {
                    lines.push(
                        ...this.wrap(
                            `    ${this.oneLine(`${answer.id}: ${answer.pass === null ? 'unclear' : answer.pass ? 'yes' : 'no'}${answer.optional ? ' (optional)' : ''}`)}`
                        )
                    );
                    for (const text of [answer.note, answer.reason, ...answer.evidence])
                        if (text)
                            lines.push(...this.wrap(`      ${this.oneLine(text)}`));
                }
                for (const [name, key] of [
                    ['Work', step.work?.key],
                    ['Final reply', step.final_reply],
                    ['Transcript', step.transcript],
                    ['Tool output', step.tool_output],
                ])
                    if (key)
                        lines.push(...this.wrap(`    ${name}: ${this.oneLine(key)}`));
                for (const folder of step.work?.omitted ?? [])
                    lines.push(...this.wrap(`    Left out: ${this.oneLine(folder)}`));
                for (const key of [
                    ...(step.judge_records ?? []),
                    ...(step.judge_transcripts ?? []),
                    ...(step.judge_tool_output ?? []),
                    ...(step.judge_evidence ?? []),
                ])
                    lines.push(...this.wrap(`    Judge record: ${this.oneLine(key)}`));
            }
            lines.push('');
        }
        return lines.join('\n').trimEnd();
    }

    private table(): string[] {
        const rows = [...this.document.summary.setups]
            .sort((left, right) => (right.score ?? -1) - (left.score ?? -1))
            .map((row) => [
                this.label(row.setup),
                this.count(row.yes, row.checks),
                this.count(row.passed, row.graded),
                this.price(row),
                this.time(row.median_time_ms),
            ]);
        const header = ['', 'Score', 'Passed', 'Cost per pass', 'Median time'];
        const widths = header.map(
            (name, index) =>
                Math.max(name.length, ...rows.map((row) => row[index]?.length ?? 0)) + 2
        );
        return [header, ...rows].map((row) =>
            row
                .map((cell, index) =>
                    index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)
                )
                .join('')
        );
    }

    private label(name: string): string {
        const setup = this.document.setups.find((row) => row.name === name);
        if (!setup) return this.oneLine(name);
        return this.oneLine(
            `${name}${setup.kind === 'plain' ? ' (plain)' : setup.kind === 'release' && setup.version ? ` (${setup.version})` : ''}${Object.keys(setup.swaps).length ? ' (swapped)' : ''}`
        );
    }

    private time(milliseconds: number | null): string {
        if (milliseconds === null) return 'unknown';
        const seconds = Math.round(milliseconds / 1000);
        return seconds < 60 ? `${seconds} sec` : `${Math.round(seconds / 60)} min`;
    }

    private price(row: EvalV2SetupSummary): string {
        if (!row.passed) return 'no passes';
        if (row.subscription) {
            const estimate = row.agent_estimate.total;
            const judge = row.judge_estimate.total;
            return estimate === null || judge === null || row.cost.total === null
                ? 'subscription'
                : `$${((estimate + judge + row.cost.total) / row.passed).toFixed(2)} estimate`;
        }
        return row.cost_per_pass === null
            ? 'unknown'
            : `$${row.cost_per_pass.toFixed(2)}`;
    }

    private money(sum: EvalV2Sum): string {
        return sum.total === null
            ? `unknown ($${sum.known.toFixed(2)} known)`
            : `$${sum.total.toFixed(2)}`;
    }

    private count(yes: number, count: number): string {
        return `${yes} of ${count}${count >= 20 ? ` (${Math.round((100 * yes) / count)}%)` : ''}`;
    }

    private oneLine(value: string, limit?: number): string {
        const plain = [...stripVTControlCharacters(value)]
            .map((character) => {
                const code = character.codePointAt(0) ?? 0;
                if (code < 32 || (code >= 127 && code <= 159)) return ' ';
                if (
                    (code >= 0x202a && code <= 0x202e) ||
                    (code >= 0x2066 && code <= 0x2069) ||
                    code === 0xfeff
                )
                    return '';
                return character;
            })
            .join('')
            .replace(/\s+/gu, ' ')
            .trim();
        return limit !== undefined && plain.length > limit
            ? `${plain.slice(0, limit - 3)}...`
            : plain;
    }

    private wrap(value: string): string[] {
        const indent = value.match(/^ */u)?.[0] ?? '';
        const lines: string[] = [];
        let line = indent;
        for (const word of this.oneLine(value).split(' ')) {
            if (line.length > indent.length && line.length + word.length + 1 > 80) {
                lines.push(line);
                line = indent;
            }
            line += `${line.length > indent.length ? ' ' : ''}${word}`;
        }
        lines.push(line);
        return lines;
    }
}
