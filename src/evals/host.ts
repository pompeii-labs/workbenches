import { RunnerOutput } from '../runs/runner-output.js';
import type { ResolvedWorkbench } from '../types.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { EvalCheck } from './check.js';
import { EvalAssessment, type EvalAssessmentResult } from './core/assessment.js';
import type { EvalArm, EvalCase } from './core/contracts.js';
import type { EvalCostGuard } from './core/costguard.js';
import { EvalDiff } from './core/diff.js';
import { WorkbenchError } from './core/error.js';
import type { EvalJudge, JudgeResult } from './core/judge.js';
import { EvalJudgeFailure } from './core/judgefailure.js';
import type { EvalPin, EvalTrial } from './core/result.js';
import type { EvalTrialHost } from './core/suite.js';
import { EvalExecution, type EvalExecutionDependencies } from './execution.js';
import { EvalFinishedWorkspace } from './finished.js';
import { EvalGradingRuntime } from './grading.js';
import type { EvalPackage } from './package.js';
import { EvalPlainPins } from './plainpins.js';
import { EvalWorkspace } from './workspace.js';

type GradedWorkspace = EvalAssessmentResult;

export class EvalHost implements EvalTrialHost {
    private pin: EvalPin | undefined;

    constructor(
        private readonly packages: Pick<
            EvalPackage,
            | 'arm'
            | 'digest'
            | 'evalsDigest'
            | 'pinImage'
            | 'plainReference'
            | 'pinPlainImage'
        >,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly judge?: Pick<EvalJudge, 'grade'>,
        private readonly costGuard?: EvalCostGuard
    ) {}

    async inspectPlain(cases: EvalCase[]): Promise<void> {
        if (!this.pin)
            throw new WorkbenchError(
                'EVAL_PIN_MISSING',
                'Inspect the evaluation before starting'
            );
        this.pin.plain_images = await new EvalPlainPins(
            this.packages,
            this.dependencies
        ).resolve(cases);
    }

    async inspect(engineVersion: string, calibrate = false): Promise<EvalPin> {
        if (calibrate) return this.inspectGrading(engineVersion);
        const workspace = new EvalWorkspace();
        let execution: EvalExecution | undefined;
        try {
            const workbench = this.packages.arm('workbench');
            execution = new EvalExecution(
                workbench,
                await workspace.create(),
                this.dependencies,
                workspace.baselineDirectory
            );
            await execution.prepare();
            const runtime = selectedRuntime(workbench);
            this.pin = {
                package_digest: this.packages.digest,
                evals_digest: this.packages.evalsDigest,
                engine_version: engineVersion,
                runner: workbench.manifest.runner,
                runner_version: await execution.version(
                    this.dependencies.runners.resolve(workbench.manifest.runner)
                        .executable
                ),
                model: execution.configuration.canonicalModel,
                route: execution.configuration.provider,
                native_provider: execution.configuration.nativeProvider,
                native_model: execution.configuration.nativeModel,
                ...(execution.configuration.authenticationMethod
                    ? {
                          authentication_method:
                              execution.configuration.authenticationMethod,
                      }
                    : {}),
                runtime: runtime.name,
                ...(execution.runtime.preparation?.immutableReference
                    ? { image: execution.runtime.preparation.immutableReference }
                    : typeof runtime.image === 'string'
                      ? { image: runtime.image }
                      : {}),
                billing:
                    execution.configuration.authenticationMethod === 'oauth'
                        ? 'subscription'
                        : 'api',
                spec: 1,
                started_at: new Date().toISOString(),
            };
            if (
                runtime.name === 'local' &&
                (await this.dependencies.runners
                    .resolve(workbench.manifest.runner)
                    .evalConfiguration?.localGlobalConfigApplies?.(
                        this.pin.runner_version,
                        execution.runtime.environment
                    ))
            )
                this.pin.local_opencode_global_config = true;
            this.packages.pinImage(this.pin.image);
            return this.pin;
        } finally {
            try {
                await execution?.cleanup();
            } finally {
                await workspace.cleanup();
            }
        }
    }

    async trial(
        entry: EvalCase,
        arm: EvalArm,
        trial: number,
        model = this.packages.arm(arm).manifest.model.id
    ): Promise<EvalTrial> {
        const workspace = new EvalWorkspace();
        const finished = new EvalFinishedWorkspace();
        let execution: EvalExecution | undefined;
        const result: EvalTrial = {
            case: entry.name,
            split: entry.split,
            arm,
            trial,
            model,
            passed: null,
            score: null,
            verdicts: [],
            agent_cost: 0,
            judge_cost: 0,
            tokens: {
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                judge_input: 0,
                judge_output: 0,
            },
            wall_time_ms: 0,
            final_response_length: 0,
        };
        const start = performance.now();
        let environment = this.dependencies.environment;
        let phase: NonNullable<EvalTrial['infra_failure']>['phase'] = 'runtime';
        try {
            const workbench = this.packages.arm(arm, entry, model);
            const plainReference =
                arm === 'plain' ? this.packages.plainReference(entry) : undefined;
            const plainImage = this.pin?.plain_images?.find(
                (pin) => pin.reference === plainReference
            );
            if (plainReference && !plainImage)
                throw new WorkbenchError(
                    'EVAL_PIN_MISSING',
                    'Pin the plain image before starting trials'
                );
            if (plainImage) result.plain_image = plainImage;
            execution = new EvalExecution(
                workbench,
                await workspace.create(entry.fixture),
                this.dependencies,
                workspace.baselineDirectory
            );
            await execution.prepare();
            environment = { ...environment, ...execution.runtime.environment };
            await this.assertPin(
                workbench,
                execution,
                plainImage?.runtime_image ??
                    (arm === 'workbench' ? this.pin?.image : undefined)
            );
            phase = 'runner';
            const run = await execution.run(entry.prompt, entry.timeoutMinutes);
            result.final_response_length = [...run.finalResponse].length;
            if (!run.complete && !execution.didWork)
                throw new WorkbenchError(
                    'EVAL_RUNNER_FAILED',
                    'Runner failed before doing work'
                );
            phase = 'check';
            const reference = await finished.capture(execution.runtime);
            await execution.cleanup();
            this.costGuard?.record(execution.usage.cost_unknown);
            const graded = await this.checkWorkspace(entry, reference, {
                finalResponse: run.finalResponse,
                checking: () => {
                    phase = 'check';
                },
                judging: () => {
                    phase = 'judge';
                },
                diff: (truncated) => {
                    if (truncated) result.judge_diff_truncated = true;
                },
            });
            const grade = graded.grade;
            result.judge_cost = graded.judgeCost === undefined ? 0 : graded.judgeCost;
            if (graded.cost_unknown) result.cost_unknown = true;
            result.tokens.judge_input = graded.judgeInputTokens ?? 0;
            result.tokens.judge_output = graded.judgeOutputTokens ?? 0;
            result.passed = grade.passed;
            result.score = grade.score;
            result.verdicts = grade.verdicts;
        } catch (error) {
            if (error instanceof EvalJudgeFailure) {
                result.judge_cost = error.cost;
                if (error.cost_unknown) result.cost_unknown = true;
                result.tokens.judge_input = error.inputTokens;
                result.tokens.judge_output = error.outputTokens;
            }
            result.infra_failure = {
                ...(error instanceof WorkbenchError ? { code: error.code } : {}),
                phase,
                before_work: !execution?.didWork,
                message: RunnerOutput.failureDetail(
                    error instanceof Error ? error.message : `Eval ${phase} failed`,
                    this.packages.arm(arm, entry, model),
                    environment
                ).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' '),
            };
        } finally {
            result.wall_time_ms = Math.round(performance.now() - start);
            if (execution) {
                if (execution.permissionRejections > 0)
                    result.permission_rejections = execution.permissionRejections;
                if (execution.rejectedPermissions.size > 0)
                    result.rejected_permissions = [...execution.rejectedPermissions];
                const authentication =
                    arm === 'plain'
                        ? this.pin?.plain_models?.find((entry) => entry.model === model)
                              ?.authentication_method
                        : this.pin?.authentication_method;
                const usage = execution.usage;
                result.agent_cost = authentication === 'oauth' ? null : usage.cost;
                if (authentication !== 'oauth' && usage.cost_unknown)
                    result.cost_unknown = true;
                this.costGuard?.record(result.cost_unknown);
                result.tokens.input = usage.input;
                result.tokens.cache_read = usage.cache_read;
                result.tokens.cache_write = usage.cache_write;
                result.tokens.output = usage.output;
                result.tokens.reasoning = usage.reasoning;
            }
            try {
                try {
                    await execution?.cleanup();
                } finally {
                    try {
                        await workspace.cleanup();
                    } finally {
                        await finished.cleanup();
                    }
                }
            } catch {
                result.passed = null;
                result.score = null;
                result.verdicts = [];
                result.infra_failure ??= {
                    phase: 'runtime',
                    message: 'Eval runtime cleanup failed',
                    before_work: false,
                };
            }
            await this.dependencies.transcripts?.write(
                result,
                execution?.transcriptEvents ?? []
            );
        }
        return result;
    }

    async calibrate(entry: EvalCase): ReturnType<EvalTrialHost['calibrate']> {
        if (!entry.reference)
            throw new WorkbenchError(
                'EVAL_REFERENCE_MISSING',
                `${entry.name} has no reference`
            );
        const fixture = await this.checkWorkspace(entry);
        const reference = await this.checkWorkspace(entry, entry.reference);
        return {
            referencePassed: reference.grade.passed,
            fixturePassed: fixture.grade.passed,
            judgeCost: reference.judgeCost === undefined ? 0 : reference.judgeCost,
            ...(reference.cost_unknown ? { cost_unknown: true } : {}),
            judgeInputTokens: reference.judgeInputTokens ?? 0,
            judgeOutputTokens: reference.judgeOutputTokens ?? 0,
            ...(reference.judgeScore !== undefined
                ? { referenceJudgeScore: reference.judgeScore }
                : {}),
        };
    }

    private async checkWorkspace(
        entry: EvalCase,
        reference?: string,
        agent?: {
            finalResponse: string;
            checking(): void;
            judging(): void;
            diff(truncated: boolean): void;
        }
    ): Promise<GradedWorkspace> {
        const workspace = new EvalWorkspace();
        let execution: EvalGradingRuntime | undefined;
        let value: GradedWorkspace | undefined;
        let usage:
            | Pick<
                  JudgeResult,
                  'cost' | 'inputTokens' | 'outputTokens' | 'cost_unknown'
              >
            | undefined;
        let failure: unknown;
        let failed = false;
        try {
            const workbench = this.packages.arm('workbench');
            execution = new EvalGradingRuntime(
                this.dependencies.runtimes.resolve(selectedRuntime(workbench).name)
            );
            await execution.prepare(
                workbench,
                agent && reference
                    ? await workspace.createFinished(entry.fixture, reference)
                    : await workspace.create(entry.fixture, reference),
                this.dependencies.gradingEnvironment ?? this.dependencies.environment,
                this.dependencies.runners
                    .resolve(workbench.manifest.runner)
                    .runtimeContract(),
                workspace.baselineDirectory
            );
            if (
                this.pin?.image &&
                execution.runtime.preparation?.immutableReference !== this.pin.image
            )
                throw new WorkbenchError(
                    'EVAL_PIN_CHANGED',
                    'Grading image changed during this evaluation'
                );
            const runtime = execution.runtime;
            value = await new EvalAssessment(
                { grade: (entry) => new EvalCheck(runtime).run(entry) },
                () =>
                    new EvalDiff(runtime).against(
                        workspace.baseline,
                        workspace.baselineDirectory
                    ),
                this.judge
                    ? {
                          grade: async (input) => {
                              this.costGuard?.check();
                              const judged = await this.judge?.grade(input);
                              if (!judged)
                                  throw new WorkbenchError(
                                      'EVAL_JUDGE_MODEL_MISSING',
                                      'Judge connection is unavailable'
                                  );
                              usage = judged;
                              return judged;
                          },
                      }
                    : undefined
            ).grade(entry, reference !== undefined, agent);
        } catch (error) {
            failure = error;
            failed = true;
        } finally {
            try {
                try {
                    await execution?.cleanup();
                } finally {
                    await workspace.cleanup();
                }
            } catch (error) {
                if (!failed) failure = error;
                failed = true;
            }
        }
        if (failed) {
            if (failure instanceof EvalJudgeFailure) throw failure;
            if (usage)
                throw new EvalJudgeFailure(
                    usage.cost,
                    usage.inputTokens,
                    usage.outputTokens,
                    usage.cost_unknown
                );
            if (failure instanceof WorkbenchError) throw failure;
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Calibration workspace grading failed'
            );
        }
        if (!value)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Calibration returned no grade'
            );
        return value;
    }

    private async inspectGrading(engineVersion: string): Promise<EvalPin> {
        const workspace = new EvalWorkspace();
        const workbench = this.packages.arm('workbench');
        const runtime = selectedRuntime(workbench);
        const harness = this.dependencies.runners.resolve(workbench.manifest.runner);
        const execution = new EvalGradingRuntime(
            this.dependencies.runtimes.resolve(runtime.name)
        );
        try {
            await execution.prepare(
                workbench,
                await workspace.create(),
                this.dependencies.gradingEnvironment ?? this.dependencies.environment,
                harness.runtimeContract(),
                workspace.baselineDirectory
            );
            const version = await execution.runtime.execute({
                command: [harness.executable, '--version'],
                cwd: execution.runtime.workspaceDirectory,
                env: execution.runtime.environment,
            });
            if (version.code !== 0 || !version.stdout.trim())
                throw new WorkbenchError(
                    'EVAL_RUNNER_VERSION_FAILED',
                    'Could not pin the runner version'
                );
            this.pin = {
                package_digest: this.packages.digest,
                evals_digest: this.packages.evalsDigest,
                engine_version: engineVersion,
                runner: workbench.manifest.runner,
                runner_version: version.stdout.trim(),
                model: workbench.manifest.model.id,
                route: 'not-used',
                runtime: runtime.name,
                ...(execution.runtime.preparation?.immutableReference
                    ? { image: execution.runtime.preparation.immutableReference }
                    : {}),
                billing: 'none',
                spec: 1,
                started_at: new Date().toISOString(),
            };
            if (
                runtime.name === 'local' &&
                (await harness.evalConfiguration?.localGlobalConfigApplies?.(
                    this.pin.runner_version,
                    execution.runtime.environment
                ))
            )
                this.pin.local_opencode_global_config = true;
            this.packages.pinImage(this.pin.image);
            return this.pin;
        } finally {
            try {
                await execution.cleanup();
            } finally {
                await workspace.cleanup();
            }
        }
    }

    private async assertPin(
        workbench: ResolvedWorkbench,
        execution: EvalExecution,
        image?: string
    ): Promise<void> {
        if (!this.pin)
            throw new WorkbenchError(
                'EVAL_PIN_MISSING',
                'Inspect the evaluation before starting'
            );
        const version = await execution.version(
            this.dependencies.runners.resolve(workbench.manifest.runner).executable
        );
        const pin =
            workbench.manifest.model.id === this.pin.model &&
            workbench.packageDirectory ===
                this.packages.arm('workbench').packageDirectory
                ? this.pin
                : (this.pin.plain_models?.find(
                      (entry) => entry.model === workbench.manifest.model.id
                  ) ?? this.pin);
        if (
            version !== this.pin.runner_version ||
            execution.configuration.canonicalModel !== pin.model ||
            execution.configuration.provider !== pin.route ||
            execution.configuration.nativeProvider !== pin.native_provider ||
            execution.configuration.nativeModel !== pin.native_model ||
            execution.configuration.authenticationMethod !==
                pin.authentication_method ||
            (image && execution.runtime.preparation?.immutableReference !== image)
        )
            throw new WorkbenchError(
                'EVAL_PIN_CHANGED',
                'Runner, image, or model route changed during this evaluation'
            );
    }
}
