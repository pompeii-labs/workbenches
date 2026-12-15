import packageMetadata from '../../package.json' with { type: 'json' };
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { withRuntime } from '../workbench/runtimes.js';
import type { EvalCase } from './core/contracts.js';
import type { EvalFrozenFiles } from './core/frozenfiles.js';
import { EvalJudgeInstructions } from './core/judgeinstructions.js';
import type { EvalPackages } from './core/packages.js';
import type { EvalPlanner } from './core/planner.js';
import { EvalResult } from './core/result.js';
import type {
    EvalResultAttempt,
    EvalResultData,
    EvalResultDocument,
} from './core/resulttypes.js';
import { EvalSuite } from './core/suite.js';
import type { EvalHost } from './host.js';
import { EvalMeasurement } from './measurement.js';
import { EvalRedaction } from './redaction.js';
import type { EvalStaging } from './staging.js';
import { EvalStore } from './store.js';

/** Binds the disk host to the portable scheduler and checkpoints one public document. */
export class EvalSuiteRun {
    constructor(
        private readonly home: string,
        private readonly packages: EvalPackages,
        private readonly staging: EvalStaging,
        private readonly host: EvalHost,
        private readonly files: EvalFrozenFiles
    ) {}

    async run(
        plan: Awaited<ReturnType<EvalPlanner['build']>>,
        cases: EvalCase[],
        shared: string,
        signal: AbortSignal,
        progress: (row: EvalResultAttempt) => void
    ): Promise<EvalResultDocument> {
        if (!plan.starting) throw new Error('Missing starting trees');
        const store = new EvalStore(this.home);
        const id = store.createId();
        const dependencies = {
            home: this.home,
            runners: RunnerRegistry.standard(),
            runtimes: RuntimeRegistry.standard(),
        };
        const data: EvalResultData = {
            id,
            workbench: {
                name: this.packages.self.manifest.name,
                version: this.packages.self.manifest.version,
            },
            engine_version: packageMetadata.version,
            started_at: new Date().toISOString(),
            ended_at: null,
            status: 'running',
            options: {
                trials: plan.trials,
                parallel: plan.parallel,
                max_cost: plan.maxCost ?? null,
                runtime: plan.runtime,
            },
            setups: plan.setups.map((setup) => ({
                kind: setup.record.kind,
                reference: setup.record.reference,
                digest: setup.record.digest,
                runner: setup.record.runner,
                model: setup.record.model,
                route: setup.record.route,
                swaps: setup.record.swaps,
                name: setup.name,
                version: setup.record.version ?? setup.package.manifest.version ?? null,
                runner_version: setup.record.runnerVersion ?? 'unknown',
                image: setup.record.image ?? null,
            })),
            baseline: plan.baseline ?? null,
            ...(plan.judge && plan.judgeModel
                ? {
                      judge: {
                          model: plan.judgeModel,
                          route: plan.judge.route,
                          image: plan.judge.image ?? null,
                          instructions_version: EvalJudgeInstructions.version,
                      },
                  }
                : {}),
            cases: cases.map((entry) => {
                const hash = new Bun.CryptoHasher('sha256').update(
                    JSON.stringify(entry)
                );
                const tree = plan.starting?.get(entry.name);
                for (const [name, file] of tree?.tree.files ?? [])
                    hash.update(name)
                        .update(file.bytes)
                        .update(String(file.mode))
                        .update(file.link ?? '');
                return {
                    name: entry.name,
                    digest: `sha256:${hash.digest('hex')}`,
                    starting_commit: tree?.workspace?.commit ?? null,
                    proving: { status: 'passed', reason: null },
                    steps: ('steps' in entry ? entry.steps : [entry]).map((step) => ({
                        prompt: step.prompt,
                        checks: step.checks.flatMap((check) =>
                            check.id
                                ? [
                                      {
                                          id: check.id,
                                          source:
                                              'judge' in check
                                                  ? ('judge' as const)
                                                  : ('script' as const),
                                          optional: check.optional,
                                      },
                                  ]
                                : []
                        ),
                    })),
                };
            }),
            attempts: [],
        };
        let document = EvalResult.build(data);
        const redaction = new EvalRedaction(
            this.home,
            [
                process.env,
                ...plan.setups.map((setup) => this.host.environment(setup.package)),
            ],
            new Set(
                plan.setups.flatMap((setup) => Object.keys(setup.package.manifest.env))
            )
        );
        const measurement = new EvalMeasurement(
            id,
            withRuntime(
                await this.staging.materialize(this.packages.self),
                plan.runtime
            ),
            plan.setups,
            plan.starting,
            plan.runtime,
            this.files,
            shared,
            (setup) => ({
                ...dependencies,
                environment: this.host.environment(setup.package),
                gradingEnvironment: process.env,
            }),
            plan.judge
                ? {
                      source: this.host.judgePackage,
                      inspection: plan.judge,
                      dependencies: {
                          ...dependencies,
                          environment: this.host.judgeEnvironment,
                      },
                  }
                : undefined
        );
        const reported = new Set<string>();
        try {
            await new EvalSuite(
                plan.order,
                plan.parallel,
                measurement,
                {
                    save: async (attempts, status, ended) => {
                        const safe = attempts.map((row) => ({
                            ...row,
                            reason:
                                row.reason === null ? null : redaction.text(row.reason),
                            steps: row.steps.map((step) => ({
                                ...step,
                                answers: step.answers.map((answer) => ({
                                    ...answer,
                                    note: answer.note
                                        ? redaction.text(answer.note)
                                        : null,
                                    reason: answer.reason
                                        ? redaction.text(answer.reason)
                                        : null,
                                    evidence: answer.evidence.map((text) =>
                                        redaction.text(text)
                                    ),
                                })),
                            })),
                        }));
                        document = EvalResult.build({
                            ...data,
                            setups: data.setups.map((setup) => ({
                                ...setup,
                                runner_version:
                                    plan.setups.find((row) => row.name === setup.name)
                                        ?.record.runnerVersion ?? setup.runner_version,
                            })),
                            attempts: safe,
                            status,
                            ended_at: ended,
                        });
                        await store.write(id, document);
                        for (const row of document.attempts) {
                            const key = `${row.case}/${row.setup}/${row.number}`;
                            if (!reported.has(key)) {
                                reported.add(key);
                                progress(row);
                            }
                        }
                    },
                },
                () => new Date().toISOString(),
                plan.maxCost
            ).run(signal);
        } catch (error) {
            if (document.status !== 'failed') {
                document = EvalResult.build({
                    ...document,
                    status: signal.aborted ? 'cancelled' : 'failed',
                    ended_at: new Date().toISOString(),
                });
                try {
                    await store.write(id, document);
                } catch {
                    throw new Error(
                        `Evaluation ${id} could not save its result: ${redaction.text(error instanceof Error ? error.message : String(error))}`
                    );
                }
            }
        }
        return document;
    }
}
