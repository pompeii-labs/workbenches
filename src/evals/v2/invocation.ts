import { YAML } from 'bun';
import { RegistryAccountStore } from '../../registry/account-store.js';
import { RunnerRegistry } from '../../runners/registry.js';
import { RuntimeRegistry } from '../../runtimes/registry.js';
import { WorkbenchEnvironment } from '../../workbench/environment.js';
import type { ResolvedWorkbenchReference } from '../../workbench/resolver.js';
import { selectedRuntime } from '../../workbench/runtimes.js';
import { WorkbenchError } from '../core/error.js';
import { EvalV2Files } from '../core/v2/files.js';
import { EvalV2Format } from '../core/v2/format.js';
import { EvalV2Packages } from '../core/v2/packages.js';
import { EvalV2Planner } from '../core/v2/planner.js';
import { EvalV2Proof } from '../core/v2/proof.js';
import { EvalV2ProofText } from '../core/v2/prooftext.js';
import { EvalV2Resolution } from '../core/v2/resolution.js';
import { EvalV2Starting } from '../core/v2/starting.js';
import { evalRuntime } from '../runtime.js';
import { EvalV2Calibration } from './calibration.js';
import { EvalV2Execution } from './execution.js';
import { EvalV2Grading } from './grading.js';
import { EvalV2Host } from './host.js';
import { EvalV2ProofFiles } from './proof.js';
import { EvalV2RegistryClient } from './registry.js';
import { EvalV2Render } from './render.js';
import { EvalV2Report } from './report.js';
import { EvalV2Repository } from './repository.js';
import { EvalV2Staging } from './staging.js';

export interface EvalV2InvocationOptions {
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
export class EvalV2Invocation {
    constructor(
        private readonly output: {
            message(text: string, kind: 'info', stream: 'stderr' | 'stdout'): void;
        },
        private readonly consent: () => Promise<boolean>
    ) {}

    async run(
        args: EvalV2InvocationOptions,
        raw: string[],
        home: string,
        resolved: ResolvedWorkbenchReference
    ): Promise<void> {
        for (const flag of ['vs', 'no-compare', 'split'])
            if (
                raw.some(
                    (value) => value === `--${flag}` || value.startsWith(`--${flag}=`)
                )
            )
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    `--${flag} is spec 1 only; use setups in evals/eval.yml and --setup for spec 2`
                );
        const staging = new EvalV2Staging();
        const controller = new AbortController();
        const interrupt = () =>
            controller.abort(
                new WorkbenchError('EVAL_CANCELLED', 'Evaluation cancelled')
            );
        process.once('SIGINT', interrupt);
        let failed = false;
        try {
            const frozen = await staging.freeze(resolved.workbench);
            const definition = await new EvalV2Format(
                new EvalV2Files(frozen),
                YAML.parse,
                RunnerRegistry.standard()
            ).load('');
            if (!definition)
                throw new WorkbenchError(
                    'EVAL_CONFIG_MISSING',
                    'This package has no evals/'
                );
            const packages = new EvalV2Packages(frozen, YAML.stringify, YAML.parse);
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
            const host = new EvalV2Host(packages, staging, home, overrides);
            const runtime = selectedRuntime(
                evalRuntime(
                    { ...resolved.workbench, manifest: packages.self.manifest },
                    args.runtime
                )
            ).name;
            const plan = await new EvalV2Planner(
                definition,
                new EvalV2Resolution(
                    packages,
                    new EvalV2RegistryClient(home),
                    EvalV2Staging.digest,
                    registryName
                ),
                host,
                new EvalV2Starting(
                    new EvalV2Files(frozen),
                    definition.directory,
                    new EvalV2Repository(staging, process.env)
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
                        ? JSON.stringify(new EvalV2Render(plan).document())
                        : new EvalV2Render(plan).text(),
                    'info',
                    'stdout'
                );
                return;
            }
            this.output.message(
                new EvalV2Render(plan).text() +
                    (args.calibrate
                        ? `\nCalibration: ${EvalV2Calibration.sessions(cases)} judge sessions, each with at most one fresh retry.`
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
                    ? new EvalV2Calibration(
                          host.judgePackage,
                          plan.judge,
                          runtime,
                          {
                              home,
                              environment: host.judgeEnvironment,
                              runners: RunnerRegistry.standard(),
                              runtimes: RuntimeRegistry.standard(),
                          },
                          new EvalV2Files(frozen),
                          `${definition.directory}/shared`,
                          plan.maxCost
                      )
                    : undefined;
            const proof = await new EvalV2Proof(
                new EvalV2ProofFiles(
                    new EvalV2Files(frozen),
                    plan.starting,
                    new EvalV2Grading(
                        evalRuntime(await staging.materialize(packages.self), runtime),
                        new EvalV2Files(frozen),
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
            const text = new EvalV2ProofText(proof.calibration).text();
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
            const result = await new EvalV2Execution(
                home,
                packages,
                staging,
                host,
                new EvalV2Files(frozen)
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
                args.json ? JSON.stringify(result) : new EvalV2Report(result).text(),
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
