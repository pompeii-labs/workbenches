import type { EvalArm, EvalCase, EvalDefinition } from './contracts.js';
import { EvalCostGuard } from './costguard.js';
import { WorkbenchError } from './error.js';
import { EvalJudgeFailure } from './judgefailure.js';
import type { EvalCalibrationResult, EvalTrial } from './result.js';

export interface EvalTrialHost {
    trial(
        entry: EvalCase,
        arm: EvalArm,
        trial: number,
        model?: string
    ): Promise<EvalTrial>;
    calibrate(entry: EvalCase): Promise<{
        referencePassed: boolean;
        fixturePassed: boolean;
        referenceJudgeScore?: number;
        judgeCost?: number | null;
        cost_unknown?: true;
        judgeInputTokens?: number;
        judgeOutputTokens?: number;
    }>;
}

export interface EvalSelection {
    cases?: string[];
    split?: 'train' | 'holdout' | 'all';
    models?: string[];
    trials?: number;
    parallel?: number;
    maxCost?: number;
}

export interface EvalJob {
    entry: EvalCase;
    arm: EvalArm;
    model?: string;
    trial: number;
}

export function selectCases(
    definition: EvalDefinition,
    options: EvalSelection
): EvalCase[] {
    if (options.split && !['train', 'holdout', 'all'].includes(options.split))
        throw new WorkbenchError('EVAL_OPTIONS_INVALID', 'Invalid split');
    if (
        options.trials !== undefined &&
        (!Number.isSafeInteger(options.trials) || options.trials < 1)
    )
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            'trials must be a positive integer'
        );
    if (
        options.parallel !== undefined &&
        (!Number.isSafeInteger(options.parallel) || options.parallel < 1)
    )
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            'parallel must be a positive integer'
        );
    if (
        options.maxCost !== undefined &&
        (!Number.isFinite(options.maxCost) || options.maxCost < 0)
    )
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            'max-cost must be a nonnegative number'
        );
    const cases = definition.cases.filter(
        (entry) =>
            (!options.split ||
                options.split === 'all' ||
                entry.split === options.split) &&
            (!options.cases?.length || options.cases.includes(entry.name))
    );
    for (const name of options.cases ?? [])
        if (!cases.some((entry) => entry.name === name))
            throw new WorkbenchError('EVAL_CASE_UNKNOWN', `No selected case: ${name}`);
    if (!cases.length)
        throw new WorkbenchError('EVAL_CASES_EMPTY', 'No cases selected');
    if (
        !Number.isSafeInteger(
            cases.length * (options.trials ?? 3) * (1 + (options.models?.length ?? 1))
        )
    )
        throw new WorkbenchError('EVAL_OPTIONS_INVALID', 'Trial count is too large');
    return cases;
}

/** Computes a slot lazily so a large, capped plan never allocates all its jobs. */
export function evalJob(
    cases: EvalCase[],
    options: EvalSelection,
    index: number
): EvalJob {
    const models = options.models ?? [''];
    const arms = 1 + models.length;
    const perCase = arms * (options.trials ?? 3);
    const entry = cases[Math.floor(index / perCase)];
    if (!entry)
        throw new WorkbenchError(
            'EVAL_SCHEDULE_INVALID',
            'Trial selection was inconsistent'
        );
    const arm = index % arms;
    const model = models[arm - 1];
    return {
        entry,
        arm: arm === 0 ? 'workbench' : 'plain',
        ...(model ? { model } : {}),
        trial: Math.floor((index % perCase) / arms) + 1,
    };
}

/** Owns scheduling and the one permitted retry before any agent work. */
export class EvalSuite {
    constructor(
        private readonly definition: EvalDefinition,
        private readonly host: Pick<EvalTrialHost, 'trial' | 'calibrate'>,
        private readonly costGuard?: EvalCostGuard
    ) {}

    select(options: EvalSelection): EvalCase[] {
        return selectCases(this.definition, options);
    }

    async run(options: EvalSelection): Promise<{
        trials: EvalTrial[];
        capReached: boolean;
        stopped_cost_unknown?: true;
    }> {
        const cases = this.select(options);
        const jobs =
            cases.length * (1 + (options.models?.length ?? 1)) * (options.trials ?? 3);
        const trials: EvalTrial[] = [];
        let next = 0;
        let cost = 0;
        let capReached = false;
        const guard = this.costGuard ?? new EvalCostGuard(options.maxCost);
        const worker = async () => {
            while (next < jobs) {
                if (guard.stopped) break;
                if (options.maxCost !== undefined && cost >= options.maxCost) {
                    capReached = true;
                    break;
                }
                const job = evalJob(cases, options, next++);
                const result = await this.host.trial(
                    job.entry,
                    job.arm,
                    job.trial,
                    job.model
                );
                trials.push(result);
                guard.record(result.cost_unknown);
                // The cap can count only the cost runners report.
                cost += (result.agent_cost ?? 0) + (result.judge_cost ?? 0);
                if (
                    result.infra_failure &&
                    ['runner', 'runtime'].includes(result.infra_failure.phase) &&
                    result.infra_failure.before_work === true
                ) {
                    if (guard.stopped) continue;
                    if (options.maxCost !== undefined && cost >= options.maxCost) {
                        capReached = true;
                        continue;
                    }
                    const retry = await this.host.trial(
                        job.entry,
                        job.arm,
                        job.trial,
                        job.model
                    );
                    trials.push(retry);
                    guard.record(retry.cost_unknown);
                    cost += (retry.agent_cost ?? 0) + (retry.judge_cost ?? 0);
                }
            }
        };
        await Promise.all(
            Array.from({ length: Math.min(options.parallel ?? 1, jobs) }, worker)
        );
        trials.sort(
            (left, right) =>
                left.case.localeCompare(right.case) ||
                left.arm.localeCompare(right.arm) ||
                left.model.localeCompare(right.model) ||
                left.trial - right.trial
        );
        return {
            trials,
            capReached,
            ...(guard.stopped ? { stopped_cost_unknown: true } : {}),
        };
    }

    async calibrate(options: EvalSelection): Promise<EvalCalibrationResult[]> {
        const cases = this.select(options);
        for (const entry of cases)
            if (!entry.reference)
                throw new WorkbenchError(
                    'EVAL_REFERENCE_MISSING',
                    `${entry.name} has no reference/`
                );
        const results: EvalCalibrationResult[] = [];
        let cost = 0;
        const guard = this.costGuard ?? new EvalCostGuard(options.maxCost);
        for (const entry of cases) {
            try {
                if (entry.rubric) guard.check();
                if (
                    entry.rubric &&
                    options.maxCost !== undefined &&
                    cost >= options.maxCost
                )
                    throw new WorkbenchError(
                        'EVAL_COST_LIMIT',
                        'Calibration cost cap reached before grading this case'
                    );
                const value = await this.host.calibrate(entry);
                cost += value.judgeCost ?? 0;
                guard.record(value.cost_unknown);
                results.push({
                    case: entry.name,
                    passed:
                        value.referencePassed &&
                        !value.fixturePassed &&
                        (!entry.rubric ||
                            (value.referenceJudgeScore !== undefined &&
                                value.referenceJudgeScore >= 0.8)),
                    reference_passed: value.referencePassed,
                    fixture_passed: value.fixturePassed,
                    judge_cost: value.judgeCost === undefined ? 0 : value.judgeCost,
                    ...(value.cost_unknown ? { cost_unknown: true } : {}),
                    judge_tokens: {
                        input: value.judgeInputTokens ?? 0,
                        output: value.judgeOutputTokens ?? 0,
                    },
                    ...(value.referenceJudgeScore !== undefined
                        ? { reference_judge_score: value.referenceJudgeScore }
                        : {}),
                });
            } catch (error) {
                const judge = error instanceof EvalJudgeFailure;
                const failedCost = judge ? error.cost : 0;
                guard.record(judge && error.cost_unknown);
                cost += failedCost ?? 0;
                results.push({
                    case: entry.name,
                    passed: false,
                    reference_passed: null,
                    fixture_passed: null,
                    judge_cost: failedCost,
                    ...(judge && error.cost_unknown ? { cost_unknown: true } : {}),
                    judge_tokens: {
                        input: judge ? error.inputTokens : 0,
                        output: judge ? error.outputTokens : 0,
                    },
                    infra_failure: {
                        phase: judge ? 'judge' : 'check',
                        message:
                            error instanceof WorkbenchError
                                ? error.message
                                : 'Calibration infrastructure failed',
                    },
                });
            }
        }
        return results;
    }
}
