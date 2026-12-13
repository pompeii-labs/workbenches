import type { EvalReport, EvalStatistics } from './core/report.js';
import type { EvalCalibrationResult, EvalPin, EvalTrial } from './core/result.js';

export interface EvalReportDocument {
    id: string;
    pin: EvalPin;
    plan?: {
        alias?: string;
        trials?: number;
        cases?: { name: string; split: string }[];
    };
    summary?: ReturnType<EvalReport['summarize']>;
    calibration?: EvalCalibrationResult[];
    trials?: EvalTrial[];
    cap_reached?: boolean;
    stopped_cost_unknown?: true;
}

interface ReportColors {
    green(value: string): string;
    orange(value: string): string;
    dim(value: string): string;
}
interface RenderOptions {
    resultPath?: string;
    colors?: ReportColors;
}
const identity = (value: string) => value;
const plainColors: ReportColors = { green: identity, orange: identity, dim: identity };

/** Human output consumes the same recorded statistics as result.json. */
export class EvalRender {
    static readonly localOpenCodeGlobalConfig =
        'Local OpenCode 1 loads your global OpenCode config into both arms and the judge. Use --runtime docker for a clean comparison.';

    constructor(
        private readonly document: EvalReportDocument,
        private readonly options: RenderOptions = {}
    ) {}

    failures(selection: { case?: string; setup?: string } = {}): string {
        const lines: string[] = [];
        for (const row of this.document.trials ?? []) {
            if (selection.case && row.case !== selection.case) continue;
            if (selection.setup && row.arm !== selection.setup) continue;
            const failed = row.verdicts.filter(
                (check) => check.required && check.score !== 1
            );
            if (row.passed !== null && !row.infra_failure && !failed.length) continue;
            lines.push(oneLine(`${row.case} / ${row.arm} #${row.trial}`));
            for (const check of failed)
                lines.push(
                    oneLine(
                        `  ${check.id}: ${check.score}: ${check.note ?? 'No reason recorded.'}`
                    )
                );
            if (row.infra_failure || row.passed === null)
                lines.push(
                    oneLine(
                        `  ungraded: ${row.infra_failure?.message ?? 'No reason recorded.'}`
                    )
                );
        }
        return lines.length
            ? `${lines.join('\n')}\nSpec 1 did not keep finished-work archives.`
            : 'No failing attempts.';
    }

    text(): string {
        const { pin, plan, summary, calibration } = this.document;
        const colors = this.options.colors ?? plainColors;
        const lines: string[] = [];
        if (calibration) {
            const passed = calibration.filter((entry) => entry.passed).length;
            lines.push(
                `Calibration ${passed === calibration.length ? 'passed' : 'failed'}   ${passed}/${calibration.length} cases`
            );
            if (
                pin.local_opencode_global_config &&
                calibration.some((entry) => entry.reference_judge_score !== undefined)
            )
                lines.push(`  ${EvalRender.localOpenCodeGlobalConfig}`);
            for (const entry of calibration) {
                lines.push(
                    `  ${entry.case}  ${entry.passed ? 'passed' : 'failed'}  reference ${status(entry.reference_passed)}  fixture ${status(entry.fixture_passed)}  judge ${decimal(entry.reference_judge_score ?? null)}`
                );
                if (entry.infra_failure)
                    lines.push(
                        `  Infrastructure: ${entry.infra_failure.phase}: ${oneLine(entry.infra_failure.message)}`
                    );
            }
        } else if (summary) {
            const trials = this.document.trials ?? [];
            const count = plan?.cases?.length ?? summary.cases.length;
            const perCase =
                plan?.trials ?? Math.max(0, ...trials.map((entry) => entry.trial));
            lines.push(
                `wb eval ${plan?.alias ?? this.document.id}   ${count} ${count === 1 ? 'case' : 'cases'} x ${perCase} ${perCase === 1 ? 'trial' : 'trials'}   ${pin.runtime}   ${pin.model} via ${pin.route}`
            );
            if (pin.runtime === 'local' && summary.arms.plain.length)
                lines.push(
                    '  Local expertise-only comparison: all arms use the same machine.'
                );
            if (pin.local_opencode_global_config)
                lines.push(`  ${EvalRender.localOpenCodeGlobalConfig}`);
            const arms = [
                {
                    label: 'Workbench',
                    model: pin.model,
                    arm: 'workbench',
                    value: summary.arms.workbench,
                },
                ...summary.arms.plain.map((value) => ({
                    label: value.model,
                    model: value.model,
                    arm: 'plain',
                    value,
                })),
            ];
            for (const arm of arms) {
                const rows = trials.filter(
                    (entry) => entry.arm === arm.arm && entry.model === arm.model
                );
                const rejections = rows.reduce(
                    (sum, entry) => sum + (entry.permission_rejections ?? 0),
                    0
                );
                if (rejections)
                    lines.push(
                        colors.orange(
                            `  ${arm.label}: ${rejections} permission rejections (${[...new Set(rows.flatMap((entry) => entry.rejected_permissions ?? []))].join(', ')}).`
                        )
                    );
            }
            for (const { label, value } of arms)
                if (value.unpriced_trials)
                    lines.push(
                        colors.orange(
                            `  ${label}: no cost reported for ${value.unpriced_trials} ${value.unpriced_trials === 1 ? 'trial' : 'trials'}, so cost/pass is n/a.`
                        )
                    );
            lines.push('');
            const table = [
                ['', 'pass rate', '95% CI', 'score', 'cost/pass', 'median time'],
                ...arms.map(({ label, value }) => [
                    label,
                    `${value.n ? `${Math.round((value.passed / value.n) * 100)}%` : 'n/a'}  ${value.passed}/${value.n}`,
                    `${Math.round(value.pass_interval[0] * 100)} to ${Math.round(value.pass_interval[1] * 100)}%`,
                    decimal(value.mean_score),
                    value.cost_per_pass === null
                        ? 'n/a'
                        : `$${value.cost_per_pass.toFixed(2)}`,
                    duration(value.median_wall_time_ms),
                ]),
            ];
            lines.push(...tableLines(table));
            for (const comparison of summary.comparisons) {
                const adjusted =
                    summary.comparisons.length > 1
                        ? `, Holm-adjusted p = ${comparison.p_adjusted.toFixed(2)}`
                        : '';
                lines.push(
                    '',
                    `  vs ${comparison.model}  ${comparison.difference >= 0 ? '+' : ''}${Number((comparison.difference * 100).toFixed(1))} pts    p = ${comparison.p_value.toFixed(2)}${adjusted}, paired permutation test over ${comparison.cases} ${comparison.cases === 1 ? 'case' : 'cases'}`
                );
                if (comparison.significant) {
                    const text = `  Significant: Workbench ${comparison.difference > 0 ? 'better' : 'worse'} than ${comparison.model}`;
                    lines.push(
                        comparison.difference > 0
                            ? colors.green(text)
                            : colors.orange(text)
                    );
                } else {
                    lines.push(
                        `  Not significant. ${comparison.differing_cases} ${comparison.differing_cases === 1 ? 'case differed' : 'cases differed'}; at least ${comparison.minimum_differing_cases} must differ for any result to be significant.`
                    );
                }
            }
            lines.push(
                '',
                ...tableLines([
                    ['Case', 'Split', ...arms.map((arm) => arm.label)],
                    ...summary.cases.map((entry) => [
                        entry.case,
                        entry.split ?? '',
                        fraction(entry.workbench),
                        ...summary.arms.plain.map((arm) =>
                            fraction(
                                entry.plain.find((value) => value.model === arm.model)
                            )
                        ),
                    ]),
                ])
            );
            const failures: string[][] = [];
            const transcripts: (string | undefined)[] = [];
            for (const arm of arms)
                for (const entry of summary.cases) {
                    const rows = trials.filter(
                        (trial) =>
                            trial.case === entry.case &&
                            trial.arm === arm.arm &&
                            trial.model === arm.model &&
                            !trial.infra_failure &&
                            trial.passed === false
                    );
                    if (!rows.length) continue;
                    const total = trials.filter(
                        (trial) =>
                            trial.case === entry.case &&
                            trial.arm === arm.arm &&
                            trial.model === arm.model &&
                            !trial.infra_failure &&
                            trial.passed !== null
                    ).length;
                    const verdicts = [
                        ...new Set(
                            rows.flatMap((trial) =>
                                trial.verdicts
                                    .filter(
                                        (verdict) =>
                                            verdict.required && verdict.score < 1
                                    )
                                    .map((verdict) => verdict.id)
                            )
                        ),
                    ].map((id) => {
                        const failed = rows.flatMap((trial) =>
                            trial.verdicts.filter(
                                (verdict) =>
                                    verdict.id === id &&
                                    verdict.required &&
                                    verdict.score < 1
                            )
                        );
                        const note = failed.find((verdict) =>
                            verdict.note?.trim()
                        )?.note;
                        return `${id} ${failed.length}/${total}${note ? `: ${oneLine(note, 120)}` : ''}`;
                    });
                    failures.push([arm.label, entry.case, verdicts.join(', ')]);
                    transcripts.push(rows[0]?.transcript);
                }
            if (failures.length)
                lines.push(
                    '',
                    '  Failures',
                    ...tableLines(failures).flatMap((line, index) => [
                        colors.orange(`  ${line}`),
                        ...(transcripts[index]
                            ? [colors.dim(`      ${transcripts[index]}`)]
                            : []),
                    ])
                );
            const excluded = trials.filter((trial) => trial.infra_failure);
            if (excluded.length) lines.push('');
            for (const trial of excluded) {
                const error = trial.infra_failure;
                if (error)
                    lines.push(
                        colors.orange(
                            `  1 trial excluded: ${error.code ?? 'infrastructure failure'} (${error.phase}; ${trial.case}, ${trial.arm === 'workbench' ? 'Workbench' : trial.model} trial ${trial.trial}): ${oneLine(error.message, 160)}`
                        )
                    );
            }
            if (this.document.cap_reached)
                lines.push('  Cost cap reached; partial measurement.');
        }
        if (this.document.stopped_cost_unknown)
            lines.push(
                '  Stopped because a cost was unknown; the cost cap cannot be kept.'
            );
        if (this.options.resultPath) lines.push(`  Report: ${this.options.resultPath}`);
        return lines.join('\n');
    }

    static calibrationPlan(
        cases: string[],
        cap: number | undefined,
        judge?: EvalPin['judge_route']
    ): string {
        return [
            `Eval plan: ${cases.join(', ')}`,
            'Reference and fixture checks; calibration, no agent calls',
            `Judge: ${judge ? `${judge.model} via ${judge.provider}` : 'none'}; cap: ${cap === undefined ? 'none' : `$${cap}`}`,
        ].join('\n');
    }
}

function tableLines(rows: string[][]): string[] {
    const widths = (rows[0] ?? []).map((_, index) =>
        Math.max(...rows.map((row) => Bun.stringWidth(row[index] ?? '')))
    );
    return rows.map((row) =>
        `  ${row.map((value, index) => value + ' '.repeat(Math.max(0, (widths[index] ?? 0) - Bun.stringWidth(value)))).join('   ')}`.trimEnd()
    );
}
function fraction(value: EvalStatistics | undefined): string {
    return value ? `${value.passed}/${value.n}` : '0/0';
}
function status(value: boolean | null): string {
    return value === null ? 'ungraded' : value ? 'passed' : 'failed';
}
function decimal(value: number | null): string {
    return value === null ? 'n/a' : value.toFixed(2);
}
function duration(value: number | null): string {
    if (value === null) return 'n/a';
    const seconds = Math.round(value / 1000);
    return seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
function oneLine(value: string, maximum = Infinity): string {
    const clean = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim();
    if (clean.length <= maximum) return clean;
    return `${clean.slice(0, maximum).replace(/\s+\S*$/, '')}…`;
}
