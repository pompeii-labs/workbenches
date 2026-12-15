import { stripVTControlCharacters } from 'node:util';
import type {
    EvalV2ResultAttempt,
    EvalV2ResultDocument,
    EvalV2ResultStep,
    EvalV2SetupSummary,
    EvalV2Sum,
} from '../core/v2/resulttypes.js';
import { EvalV2WinnerPick } from '../core/v2/winner.js';

type EvalV2KeptFiles = Pick<
    EvalV2ResultStep,
    | 'work'
    | 'final_reply'
    | 'transcript'
    | 'tool_output'
    | 'judge_records'
    | 'judge_transcripts'
    | 'judge_tool_output'
    | 'judge_evidence'
>;

/** What an attempt's details need: its answers, and which files were kept. */
export interface EvalV2ReportAttempt
    extends Pick<EvalV2ResultAttempt, 'case' | 'setup' | 'number' | 'reason'> {
    status: string;
    steps: (Pick<EvalV2ResultStep, 'answers' | 'ended'> &
        Partial<EvalV2KeptFiles> & { files?: string[]; omitted?: string[] })[];
}

export interface EvalV2ReportDocument
    extends Omit<EvalV2ResultDocument, 'attempts' | 'cases'> {
    cases: { name: string; steps: unknown[] }[];
    attempts: (Omit<EvalV2ResultAttempt, 'steps'> & {
        steps: (Omit<EvalV2ResultStep, keyof EvalV2KeptFiles> &
            Partial<EvalV2KeptFiles> & { files?: string[] })[];
    })[];
}

/** Presents only the recorded document, never a runtime or native payload. */
export class EvalV2Report {
    constructor(
        private readonly document: EvalV2ReportDocument,
        private readonly state?: {
            status: string;
            stop_reason: string | null;
            error?: string | null;
            incomplete?: boolean;
        }
    ) {}

    /** Why an evaluation ended early. The status already says cancelled or failed. */
    static ending(state: {
        stop_reason: string | null;
        error?: string | null;
    }): string {
        const stops: Record<string, string> = {
            cap_reached: 'the cost cap was reached',
            unknown_cost: "a session's cost is unknown, so the cap stopped new work",
        };
        return [state.stop_reason && stops[state.stop_reason], state.error]
            .flatMap((reason) => (reason ? [`: ${reason}`] : []))
            .join('');
    }

    text(): string {
        const { summary } = this.document;
        const lines: string[] = [];
        if (
            this.state &&
            (this.state.status !== 'completed' ||
                this.state.stop_reason ||
                this.state.incomplete)
        )
            lines.push(
                ...this.wrap(
                    `Evaluation ${this.state.status}${this.state.incomplete ? ' (incomplete)' : ''}${EvalV2Report.ending(this.state)}`
                ),
                ''
            );
        lines.push(...this.winner());
        for (const comparison of summary.comparisons) {
            // A named winner already says how sure the result is.
            if (
                summary.winner.setup !== null &&
                comparison.verdict === 'unclear' &&
                !comparison.omitted_cases.length &&
                !comparison.disagreement
            )
                continue;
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
            lines.push('No baseline, so no changed-check lists.');
        lines.push('', ...this.table());
        if (summary.count_order_differs)
            lines.push(
                ...this.wrap(
                    'A score is the average over cases, so it can rank setups differently from the total yes answers shown here.'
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
            const reasons = new Map<string, string[]>();
            for (const row of rows) {
                const reason = row.reason ?? 'No reason recorded.';
                const group = reasons.get(reason) ?? [];
                group.push(`${row.case} / ${row.setup} #${row.number}`);
                reasons.set(reason, group);
            }
            for (const [reason, group] of reasons)
                lines.push(
                    ...this.wrap(`  ${group.join(', ')}`),
                    ...this.wrap(`    ${reason}`)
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

    failures(selection: { case?: string; setup?: string } = {}): string {
        return EvalV2Report.failures(this.document, selection);
    }

    static failures(
        document: { id: string; attempts: EvalV2ReportAttempt[] },
        selection: { case?: string; setup?: string } = {}
    ): string {
        const lines: string[] = [];
        const plain = new EvalV2ReportText();
        for (const row of document.attempts) {
            if (selection.case && row.case !== selection.case) continue;
            if (selection.setup && row.setup !== selection.setup) continue;
            const checks = row.steps.flatMap((step, index) =>
                step.answers
                    .filter((answer) => !answer.optional && answer.pass !== true)
                    .map(
                        (answer) =>
                            `step ${index + 1} / ${answer.id}: ${answer.pass === null ? 'unclear' : 'no'}: ${answer.reason ?? answer.note ?? row.reason ?? 'No reason recorded.'}`
                    )
            );
            if (row.status === 'graded' && !checks.length) continue;
            lines.push(
                plain.oneLine(
                    `${row.case} / ${row.setup} #${row.number}: ${row.status}`
                )
            );
            lines.push(
                ...(checks.length
                    ? checks
                    : [`${row.status}: ${row.reason ?? 'No reason recorded.'}`]
                ).map((line) => `  ${plain.oneLine(line)}`)
            );
            if (row.steps.some((step) => step.work || step.files?.includes('work')))
                lines.push(
                    `  ${plain.oneLine(`wb eval open ${document.id} --case ${row.case} --setup ${row.setup} --trial ${row.number}`)}`
                );
            lines.push('');
        }
        return lines.join('\n').trimEnd() || 'No failing attempts.';
    }

    details(selection: { case?: string; setup?: string }): string {
        return EvalV2Report.details(this.document, selection);
    }

    static details(
        document: { attempts: EvalV2ReportAttempt[] },
        selection: { case?: string; setup?: string }
    ): string {
        const lines: string[] = [];
        const text = new EvalV2ReportText();
        for (const row of document.attempts) {
            if (selection.case && row.case !== selection.case) continue;
            if (selection.setup && row.setup !== selection.setup) continue;
            lines.push(
                text.oneLine(`${row.case} / ${row.setup} #${row.number}: ${row.status}`)
            );
            if (row.reason) lines.push(...text.wrap(`  ${text.oneLine(row.reason)}`));
            for (const [index, step] of row.steps.entries()) {
                lines.push(
                    ...text.wrap(`  Step ${index + 1}: ${text.oneLine(step.ended)}`)
                );
                for (const answer of step.answers) {
                    lines.push(
                        ...text.wrap(
                            `    ${text.oneLine(`${answer.id}: ${answer.pass === null ? 'unclear' : answer.pass ? 'yes' : 'no'}${answer.optional ? ' (optional)' : ''}`)}`
                        )
                    );
                    for (const evidence of [
                        answer.note,
                        answer.reason,
                        ...answer.evidence,
                    ])
                        if (evidence)
                            lines.push(...text.wrap(`      ${text.oneLine(evidence)}`));
                }
                for (const [name, key] of [
                    ['Work', step.work?.key],
                    ['Final reply', step.final_reply],
                    ['Transcript', step.transcript],
                    ['Tool output', step.tool_output],
                ])
                    if (key)
                        lines.push(...text.wrap(`    ${name}: ${text.oneLine(key)}`));
                for (const folder of step.work?.omitted ?? step.omitted ?? [])
                    lines.push(...text.wrap(`    Left out: ${text.oneLine(folder)}`));
                for (const key of [
                    ...(step.judge_records ?? []),
                    ...(step.judge_transcripts ?? []),
                    ...(step.judge_tool_output ?? []),
                    ...(step.judge_evidence ?? []),
                ])
                    lines.push(...text.wrap(`    Judge record: ${text.oneLine(key)}`));
                for (const file of step.files ?? [])
                    lines.push(...text.wrap(`    File: ${text.oneLine(file)}`));
            }
            lines.push('');
        }
        return lines.join('\n').trimEnd();
    }

    private winner(): string[] {
        const { winner, cases } = this.document.summary;
        const { setup, reason } = winner;
        if (reason === 'one_setup') return [];
        const reasons = {
            passes: 'It passed the most attempts.',
            score: 'Tied with the next best on passes per case, with a higher score.',
            cost: 'As correct as the next best, for less.',
            time: 'As correct as the next best at about the same price, and faster.',
            no_passes: 'Nothing passed.',
            different_cases: "The setups weren't all graded on the same cases.",
            unknown_cost: 'The most correct setups are tied, and a price is unknown.',
            tie: 'The best setups are tied on passes, score, price and time.',
        };
        if (setup === null) return this.wrap(`No winner. ${reasons[reason]}`);
        const graded = cases.filter((entry) =>
            entry.setups.some((row) => row.graded)
        ).length;
        const needed = EvalV2WinnerPick.minimumCases(this.document.setups.length);
        return [
            ...this.wrap(
                `Winner: ${this.label(setup)}${winner.early ? ' (early)' : ''}`
            ),
            ...this.wrap(reasons[reason]),
            ...(winner.early
                ? this.wrap(
                      graded < needed
                          ? `Early, because ${graded} ${graded === 1 ? 'case' : 'cases'} can't rule out luck. That takes at least ${needed}.`
                          : 'Early, because the difference could still be luck.'
                  )
                : []),
        ];
    }

    private table(): string[] {
        const { winner, setups } = this.document.summary;
        const rows = [...setups]
            .sort(
                (left, right) =>
                    Number(right.setup === winner.setup) -
                        Number(left.setup === winner.setup) ||
                    (right.score ?? -1) - (left.score ?? -1)
            )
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
        if (row.agent_estimate.total === null) return 'subscription';
        if (row.cost_per_pass === null) return 'unknown';
        return `$${row.cost_per_pass.toFixed(2)}${row.agent_estimate.total ? ' estimate' : ''}`;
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
        return new EvalV2ReportText().oneLine(value, limit);
    }

    private wrap(value: string): string[] {
        return new EvalV2ReportText().wrap(value);
    }
}

class EvalV2ReportText {
    oneLine(value: string, limit?: number): string {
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

    wrap(value: string): string[] {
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
