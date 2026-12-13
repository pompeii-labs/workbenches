import { confirm, isCancel } from '@clack/prompts';
import { YAML } from 'bun';
import { WorkbenchError } from '../evals/core/error.js';
import { EvalV2Files } from '../evals/core/v2/files.js';
import { EvalV2Format } from '../evals/core/v2/format.js';
import { EvalV2Packages } from '../evals/core/v2/packages.js';
import { EvalV2Planner } from '../evals/core/v2/planner.js';
import { EvalV2Proof } from '../evals/core/v2/proof.js';
import { EvalV2Resolution } from '../evals/core/v2/resolution.js';
import { EvalV2Starting } from '../evals/core/v2/starting.js';
import { evalRuntime } from '../evals/runtime.js';
import { EvalV2Calibration } from '../evals/v2/calibration.js';
import { EvalV2Grading } from '../evals/v2/grading.js';
import { EvalV2Host } from '../evals/v2/host.js';
import { EvalV2ProofFiles } from '../evals/v2/proof.js';
import { EvalV2ProofText } from '../evals/v2/prooftext.js';
import { EvalV2RegistryClient } from '../evals/v2/registry.js';
import { EvalV2Render } from '../evals/v2/render.js';
import { EvalV2Repository } from '../evals/v2/repository.js';
import { EvalV2Staging } from '../evals/v2/staging.js';
import { RegistryAccountStore } from '../registry/account-store.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { WorkbenchEnvironment } from '../workbench/environment.js';
import type { ResolvedWorkbenchReference } from '../workbench/resolver.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import type { EvalCommandArguments } from './eval.js';
import { repeated } from './evaloptions.js';
import { CliPresenter } from './presenter.js';

/** Owns spec 2 consent and the deliberate stop after the plan. */
export class EvalV2Command {
    async run(
        args: EvalCommandArguments,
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
                cases: repeated(raw, 'case'),
                setups: repeated(raw, 'setup'),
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
            new CliPresenter(args.json ? { color: false } : {}).message(
                new EvalV2Render(plan).text() +
                    (args.calibrate
                        ? `\nCalibration: ${EvalV2Calibration.sessions(cases)} judge sessions, each with at most one fresh retry.`
                        : ''),
                'info',
                'stderr'
            );
            if (!args.yes) {
                const accepted = await confirm({
                    message: 'Confirm this evaluation plan?',
                });
                if (isCancel(accepted) || !accepted)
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
                new CliPresenter(args.json ? { color: false } : {}).message(
                    args.json ? JSON.stringify(proof) : text,
                    'info',
                    'stdout'
                );
                if (!proof.passed) process.exitCode = 1;
                return;
            }
            if (!proof.passed)
                throw new WorkbenchError(
                    'EVAL_CASE_REFUSED',
                    `Cases cannot run:\n${text}`
                );
            throw new WorkbenchError(
                'EVAL_VERSION_UNSUPPORTED',
                'evals/eval.yml: spec: this engine can plan spec 2 evals but not run them yet'
            );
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
}
