import { YAML } from 'bun';
import { RegistryAccountStore } from '../registry/account-store.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { WorkbenchEnvironment } from '../workbench/environment.js';
import type { ResolvedWorkbenchReference } from '../workbench/resolver.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { EvalCalibration } from './calibration.js';
import { WorkbenchError } from './core/error.js';
import { EvalFormat } from './core/format.js';
import { EvalFrozenFiles } from './core/frozenfiles.js';
import { EvalPackages } from './core/packages.js';
import { EvalPlanner } from './core/planner.js';
import { EvalProof } from './core/proof.js';
import { EvalProofText } from './core/prooftext.js';
import { EvalResolution } from './core/resolution.js';
import { EvalStarting } from './core/starting.js';
import { EvalGrading } from './grading.js';
import { EvalHost } from './host.js';
import { EvalProofFiles } from './proof.js';
import { EvalRegistryClient } from './registry.js';
import { EvalRender } from './render.js';
import { EvalReport } from './report.js';
import { EvalRepository } from './repository.js';
import { evalRuntime } from './runtime.js';
import { EvalStaging } from './staging.js';
import { EvalSuiteRun } from './suiterun.js';

export interface EvalInvocationOptions {
    json: boolean;
    yes: boolean;
    calibrate: boolean;
    'dry-run'?: boolean;
    trials?: string | undefined;
    parallel?: string | undefined;
    'max-cost'?: string | undefined;
    runtime?: string | undefined;
    'env-file'?: string | undefined;
}

/** Owns one local eval invocation, from frozen plan through cleanup. */
export class EvalInvocation {
    constructor(
        private readonly output: {
            message(text: string, kind: 'info', stream: 'stderr' | 'stdout'): void;
        },
        private readonly consent: () => Promise<boolean>
    ) {}

    async run(
        args: EvalInvocationOptions,
        raw: string[],
        home: string,
        resolved: ResolvedWorkbenchReference
    ): Promise<void> {
        const staging = new EvalStaging();
        const controller = new AbortController();
        const interrupt = () =>
            controller.abort(
                new WorkbenchError('EVAL_CANCELLED', 'Evaluation cancelled')
            );
        process.once('SIGINT', interrupt);
        let failed = false;
        try {
            const frozen = await staging.freeze(resolved.workbench);
            const definition = await new EvalFormat(
                new EvalFrozenFiles(frozen),
                YAML.parse,
                RunnerRegistry.standard()
            ).load('');
            if (!definition)
                throw new WorkbenchError(
                    'EVAL_CONFIG_MISSING',
                    'This package has no evals/'
                );
            const packages = new EvalPackages(frozen, YAML.stringify, YAML.parse);
            const registryName = resolved.registry
                ? `${resolved.registry.publisher}/${resolved.registry.workbench}`
                : resolved.source === 'local'
                  ? await new RegistryAccountStore({ home })
                        .current()
                        .then((account) =>
                            account
                                ? `${account.slug}/${packages.self.manifest.name}`
                                : undefined
                        )
                  : undefined;
            const overrides = await new WorkbenchEnvironment().load({
                rawArgs: raw,
                ...(args['env-file'] ? { envFile: args['env-file'] } : {}),
            });
            const host = new EvalHost(packages, staging, home, overrides);
            const runtime = selectedRuntime(
                evalRuntime(
                    { ...resolved.workbench, manifest: packages.self.manifest },
                    args.runtime
                )
            ).name;
            const plan = await new EvalPlanner(
                definition,
                new EvalResolution(
                    packages,
                    new EvalRegistryClient(home),
                    EvalStaging.digest,
                    registryName
                ),
                host,
                new EvalStarting(
                    new EvalFrozenFiles(frozen),
                    definition.directory,
                    new EvalRepository(staging, process.env)
                )
            ).build(runtime, {
                cases: this.repeated(raw, 'case'),
                setups: this.repeated(raw, 'setup'),
                ...(args.trials !== undefined ? { trials: Number(args.trials) } : {}),
                ...(args.parallel !== undefined
                    ? { parallel: Number(args.parallel) }
                    : {}),
                ...(args['max-cost'] !== undefined
                    ? { maxCost: Number(args['max-cost']) }
                    : {}),
            });
            const cases = definition.cases.filter((entry) =>
                plan.cases.includes(entry.name)
            );
            if (args['dry-run']) {
                this.output.message(
                    args.json
                        ? JSON.stringify(new EvalRender(plan).document())
                        : new EvalRender(plan).text(),
                    'info',
                    'stdout'
                );
                return;
            }
            this.output.message(
                new EvalRender(plan).text() +
                    (args.calibrate
                        ? `\nCalibration: ${EvalCalibration.sessions(cases)} judge sessions, each with at most one fresh retry.`
                        : ''),
                'info',
                'stderr'
            );
            if (!args.yes) {
                if (!(await this.consent()))
                    throw new WorkbenchError('EVAL_CANCELLED', 'Evaluation cancelled');
            }
            if (!plan.starting) throw new Error('Spec 2 plan has no starting files');
            const calibration =
                args.calibrate && plan.judge
                    ? new EvalCalibration(
                          host.judgePackage,
                          plan.judge,
                          runtime,
                          {
                              home,
                              environment: host.judgeEnvironment,
                              runners: RunnerRegistry.standard(),
                              runtimes: RuntimeRegistry.standard(),
                          },
                          new EvalFrozenFiles(frozen),
                          `${definition.directory}/shared`,
                          plan.maxCost
                      )
                    : undefined;
            const proof = await new EvalProof(
                new EvalProofFiles(
                    new EvalFrozenFiles(frozen),
                    plan.starting,
                    new EvalGrading(
                        evalRuntime(await staging.materialize(packages.self), runtime),
                        new EvalFrozenFiles(frozen),
                        `${definition.directory}/shared`,
                        {
                            home,
                            environment: process.env,
                            runners: RunnerRegistry.standard(),
                            runtimes: RuntimeRegistry.standard(),
                        }
                    ),
                    calibration?.grade.bind(calibration)
                ),
                Boolean(args.calibrate)
            ).run(
                definition.cases.filter((entry) => plan.cases.includes(entry.name)),
                plan.parallel,
                controller.signal
            );
            const text = new EvalProofText(proof.calibration).text();
            if (args.calibrate) {
                this.output.message(
                    args.json ? JSON.stringify(proof) : text,
                    'info',
                    'stdout'
                );
                if (calibration)
                    this.output.message(
                        `Judge records and screenshots: ${calibration.directory}`,
                        'info',
                        'stderr'
                    );
                if (!proof.passed) process.exitCode = 1;
                return;
            }
            if (!proof.passed)
                throw new WorkbenchError(
                    'EVAL_CASE_REFUSED',
                    `Cases cannot run:\n${text}`
                );
            const output = this.output;
            const result = await new EvalSuiteRun(
                home,
                packages,
                staging,
                host,
                new EvalFrozenFiles(frozen)
            ).run(
                plan,
                cases,
                `${definition.directory}/shared`,
                controller.signal,
                (row) =>
                    output.message(
                        `${row.case} ${row.setup} ${row.number}: ${row.status}${row.status === 'graded' ? (row.steps.every((step) => step.answers.every((answer) => answer.optional || answer.pass)) ? ' passed' : ' failed') : ''}, ${row.steps.some((step) => step.agent.cost === null || step.judge.cost === null) ? 'unknown cost' : `$${row.steps.reduce((sum, step) => sum + (step.agent.cost ?? 0) + (step.judge.cost ?? 0), 0).toFixed(4)}`}`,
                        'info',
                        'stderr'
                    )
            );
            output.message(
                args.json ? JSON.stringify(result) : new EvalReport(result).text(),
                'info',
                'stdout'
            );
            const attempt =
                result.attempts.find(
                    (row) =>
                        row.status === 'graded' &&
                        row.steps.some((step) =>
                            step.answers.some(
                                (answer) => !answer.optional && !answer.pass
                            )
                        )
                ) ?? result.attempts[0];
            output.message(
                `${result.id}${attempt ? `: wb eval open ${result.id} --case ${attempt.case} --setup ${attempt.setup} --trial ${attempt.number}` : ''}`,
                'info',
                args.json ? 'stderr' : 'stdout'
            );
            if (result.status === 'cancelled') process.exitCode = 130;
            else if (
                result.status === 'failed' ||
                result.attempts.some((row) => row.status === 'broken')
            )
                process.exitCode = 1;
        } catch (error) {
            failed = true;
            if (controller.signal.aborted) {
                process.exitCode = 130;
                return;
            }
            throw error;
        } finally {
            process.removeListener('SIGINT', interrupt);
            await staging.cleanup().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }

    private repeated(raw: string[], name: string): string[] {
        const values: string[] = [];
        for (let index = 0; index < raw.length; index++) {
            const value = raw[index];
            if (value === `--${name}`) {
                const next = raw[++index];
                if (!next || next.startsWith('--'))
                    throw new WorkbenchError(
                        'EVAL_OPTIONS_INVALID',
                        `--${name} requires a value`
                    );
                values.push(next);
            } else if (value?.startsWith(`--${name}=`))
                values.push(value.slice(name.length + 3));
        }
        return values;
    }
}
