import packageMetadata from '../../../package.json' with { type: 'json' };
import { RunnerRegistry } from '../../runners/registry.js';
import { RuntimeRegistry } from '../../runtimes/registry.js';
import { withRuntime } from '../../workbench/runtimes.js';
import type { EvalV2Case } from '../core/v2/contracts.js';
import type { EvalV2Files } from '../core/v2/files.js';
import { EvalV2JudgeInstructions } from '../core/v2/judgeinstructions.js';
import type { EvalV2Packages } from '../core/v2/packages.js';
import type { EvalV2Planner } from '../core/v2/planner.js';
import { EvalV2Result } from '../core/v2/result.js';
import type {
    EvalV2ResultAttempt,
    EvalV2ResultData,
    EvalV2ResultDocument,
} from '../core/v2/resulttypes.js';
import { EvalV2Suite } from '../core/v2/suite.js';
import { EvalStore } from '../store.js';
import type { EvalV2Host } from './host.js';
import { EvalV2Measurement } from './measurement.js';
import { EvalV2Redaction } from './redaction.js';
import type { EvalV2Staging } from './staging.js';

/** Binds the disk host to the portable scheduler and checkpoints one public document. */
export class EvalV2Execution {
    constructor(
        private readonly home: string,
        private readonly packages: EvalV2Packages,
        private readonly staging: EvalV2Staging,
        private readonly host: EvalV2Host,
        private readonly files: EvalV2Files
    ) {}

    async run(
        plan: Awaited<ReturnType<EvalV2Planner['build']>>,
        cases: EvalV2Case[],
        shared: string,
        signal: AbortSignal,
        progress: (row: EvalV2ResultAttempt) => void
    ): Promise<EvalV2ResultDocument> {
        if (!plan.starting) throw new Error('Missing starting trees');
        const store = new EvalStore(this.home);
        const id = store.createId();
        const dependencies = {
            home: this.home,
            runners: RunnerRegistry.standard(),
            runtimes: RuntimeRegistry.standard(),
        };
        const data: EvalV2ResultData = {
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
                          instructions_version: EvalV2JudgeInstructions.version,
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
        let document = EvalV2Result.build(data);
        const redaction = new EvalV2Redaction(
            this.home,
            [
                process.env,
                ...plan.setups.map((setup) => this.host.environment(setup.package)),
            ],
            new Set(
                plan.setups.flatMap((setup) => Object.keys(setup.package.manifest.env))
            )
        );
        const measurement = new EvalV2Measurement(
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
            await new EvalV2Suite(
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
                        document = EvalV2Result.build({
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
                document = EvalV2Result.build({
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
