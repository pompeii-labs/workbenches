import { join } from 'node:path';
import { confirm, isCancel } from '@clack/prompts';
import { YAML } from 'bun';
import packageMetadata from '../../package.json' with { type: 'json' };
import { EvalJudgeConnection } from '../evals/connection.js';
import type { EvalDefinition } from '../evals/core/contracts.js';
import { EvalCostGuard } from '../evals/core/costguard.js';
import { WorkbenchError } from '../evals/core/error.js';
import { EvalJudge } from '../evals/core/judge.js';
import { EvalPlan } from '../evals/core/plan.js';
import { EvalReport } from '../evals/core/report.js';
import { EvalSet } from '../evals/core/set.js';
import { EvalSuite } from '../evals/core/suite.js';
import { DiskEvalFiles } from '../evals/files.js';
import { EvalHost } from '../evals/host.js';
import { EvalPackage } from '../evals/package.js';
import { EvalRender } from '../evals/render.js';
import { EvalRoutePreflight } from '../evals/routepreflight.js';
import { evalRuntime } from '../evals/runtime.js';
import { EvalStore } from '../evals/store.js';
import { ActiveModelCatalog, ModelRouter } from '../models/index.js';
import { EvalTranscripts } from '../rendering/evaltranscripts.js';
import { palette } from '../rendering/status-line.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { WorkbenchEnvironment } from '../workbench/environment.js';
import type { ResolvedWorkbenchReference } from '../workbench/resolver.js';
import type { EvalCommandArguments } from './eval.js';
import { repeated } from './evaloptions.js';
import { CliPresenter } from './presenter.js';

export class EvalV1Command {
    async run(
        args: EvalCommandArguments,
        rawArgs: string[],
        home: string,
        resolved: ResolvedWorkbenchReference,
        initialDefinition: EvalDefinition
    ): Promise<void> {
        const output = new CliPresenter(args.json ? { color: false } : {});
        const evaluation = new EvalPlan(
            initialDefinition,
            resolved.workbench.manifest.model.id,
            {
                cases: repeated(rawArgs, 'case'),
                vs: repeated(rawArgs, 'vs'),
                noCompare: rawArgs.includes('--no-compare'),
                ...(args.trials !== undefined ? { trials: Number(args.trials) } : {}),
                ...(args.parallel !== undefined
                    ? { parallel: Number(args.parallel) }
                    : {}),
                ...(args['max-cost'] !== undefined
                    ? { maxCost: Number(args['max-cost']) }
                    : {}),
                ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
                ...(args.split !== undefined ? { split: args.split } : {}),
            }
        );
        const { selection, runtime } = evaluation;
        const workbench = evalRuntime(resolved.workbench, runtime);
        const runners = RunnerRegistry.standard();
        const packages = new EvalPackage(workbench, runners);
        try {
            await packages.freeze();
            const definition = await new EvalSet(new DiskEvalFiles(), YAML.parse).load(
                packages.arm('workbench').packageDirectory
            );
            if (!definition)
                throw new WorkbenchError(
                    'EVAL_CONFIG_MISSING',
                    'This package has no evals/'
                );
            const environment = new WorkbenchEnvironment(runners);
            const overrides = await environment.load({
                ...(args['env-file'] ? { envFile: args['env-file'] } : {}),
                rawArgs,
            });
            const catalog = ActiveModelCatalog.current();
            const additionalModels = [
                ...(!args.calibrate ? (selection.models ?? []) : []),
                ...(definition.judge ? [definition.judge.model] : []),
            ];
            const providerVariables = additionalModels.flatMap((model) => {
                try {
                    return new ModelRouter(catalog).providerEnvironmentNames(
                        packages.judgeSource(model)
                    );
                } catch {
                    const role = selection.models?.includes(model) ? 'PLAIN' : 'JUDGE';
                    throw new WorkbenchError(
                        `EVAL_${role}_ROUTE_UNAVAILABLE`,
                        `Model ${model} cannot run on ${workbench.manifest.runner} in ${runtime ?? workbench.selectedRuntime}`
                    );
                }
            });
            // Comparison and judge routes accept their own invocation bindings.
            const bindings = {
                ...workbench,
                manifest: {
                    ...workbench.manifest,
                    env: {
                        ...Object.fromEntries(
                            providerVariables.map((name) => [name, { required: false }])
                        ),
                        ...workbench.manifest.env,
                    },
                },
            };
            const store = new EvalStore(home);
            const id = store.createId();
            const dependencies = {
                transcripts: new EvalTranscripts(join(home, 'evals', id)),
                home,
                runners,
                runtimes: RuntimeRegistry.standard(),
                environment: environment.bind(bindings, overrides),
                gradingEnvironment: environment.bind(workbench, {
                    file: {},
                    explicit: new Map(),
                }),
            };
            const judgeConnection = new EvalJudgeConnection(packages, dependencies);
            const costGuard = new EvalCostGuard(selection.maxCost);
            const judge = definition.judge
                ? new EvalJudge(judgeConnection, definition.judge.model, costGuard)
                : undefined;
            const host = new EvalHost(packages, dependencies, judge, costGuard);
            const suite = new EvalSuite(definition, host, costGuard);
            const cases = suite.select(selection);
            if (args.calibrate && cases.some((entry) => !entry.reference))
                throw new WorkbenchError(
                    'EVAL_REFERENCE_MISSING',
                    'Every selected calibration case requires reference/'
                );
            const pin = await host.inspect(packageMetadata.version, args.calibrate);
            const routes = new EvalRoutePreflight(dependencies, catalog);
            const hasJudge = cases.some((entry) => entry.rubric);
            const models = args.calibrate ? [] : (selection.models ?? []);
            pin.plain_models = [];
            for (const model of models) {
                const source = await routes.resolve(
                    packages.judgeSource(model),
                    'plain'
                );
                const config = await packages.preparePlain(
                    catalog,
                    {
                        provider: source.nativeProvider,
                        model: source.nativeModel,
                        connection: source.provider,
                    },
                    model
                );
                const route = await routes.resolve(
                    packages.arm('plain', undefined, model),
                    'plain'
                );
                if (
                    route.provider !== source.provider ||
                    route.nativeProvider !== source.nativeProvider ||
                    route.nativeModel !== source.nativeModel ||
                    route.authenticationMethod !== source.authenticationMethod
                )
                    throw new WorkbenchError(
                        'EVAL_PLAIN_ROUTE_UNAVAILABLE',
                        `Plain model ${model} cannot preserve its route on ${pin.runner} in ${pin.runtime}`
                    );
                pin.plain_models.push({
                    model,
                    route: route.provider,
                    native_provider: route.nativeProvider,
                    native_model: route.nativeModel,
                    ...(route.authenticationMethod
                        ? { authentication_method: route.authenticationMethod }
                        : {}),
                    runner_config: config,
                    ...(packages.plainPermissionRules
                        ? { permission_rules: true }
                        : {}),
                });
            }
            if (models.length) {
                await host.inspectPlain(cases);
            }
            if (hasJudge && definition.judge) {
                const source = await routes.resolve(
                    packages.judgeSource(definition.judge.model),
                    'judge'
                );
                await packages.prepareJudge(catalog, definition.judge.model, {
                    provider: source.nativeProvider,
                    model: source.nativeModel,
                    connection: source.provider,
                });
                const route = await routes.resolve(
                    packages.judge(definition.judge.model),
                    'judge'
                );
                judgeConnection.pinRoute(route);
                pin.judge_route = {
                    model: definition.judge.model,
                    provider: route.provider,
                    native_provider: route.nativeProvider,
                    native_model: route.nativeModel,
                };
            }
            const plan = new EvalPlan(definition, pin.model, {
                ...selection,
                vs: selection.models ?? [],
                noCompare: selection.models?.length === 0,
            }).document(args.workbench, pin, args.calibrate);
            if (args['dry-run']) {
                output.text(
                    args.json ? JSON.stringify(plan) : JSON.stringify(plan, null, 2)
                );
                return;
            }
            output.message(
                args.calibrate
                    ? EvalRender.calibrationPlan(
                          cases.map((entry) => entry.name),
                          selection.maxCost,
                          pin.judge_route
                      )
                    : [
                          `Eval plan: ${cases.length} ${cases.length === 1 ? 'case' : 'cases'} (${cases.filter((entry) => entry.split === 'train').length} train, ${cases.filter((entry) => entry.split === 'holdout').length} holdout) x ${selection.trials} ${selection.trials === 1 ? 'trial' : 'trials'}`,
                          `Arms: Workbench (${pin.model})${models.map((model) => `, ${model}`).join('')}`,
                          pin.plain_models.every((entry) => entry.route === pin.route)
                              ? `Runtime: ${pin.runtime}; route: ${pin.route}`
                              : `Runtime: ${pin.runtime}; routes: ${pin.model} via ${pin.route}${pin.plain_models.map((entry) => `; ${entry.model} via ${entry.route}`).join('')}`,
                          `Judge: ${hasJudge ? `${definition.judge?.model} via ${pin.judge_route?.provider}` : 'none'}`,
                          `Total agent runs: ${cases.length * (selection.trials ?? 3) * (1 + models.length)}; cap: ${selection.maxCost === undefined ? 'none' : `$${selection.maxCost}`}`,
                      ].join('\n'),
                'info',
                'stderr'
            );
            if (pin.local_opencode_global_config && (!args.calibrate || hasJudge))
                output.message(EvalRender.localOpenCodeGlobalConfig, 'muted', 'stderr');
            if (!args.yes) {
                const accepted = await confirm({ message: 'Run this evaluation?' });
                if (isCancel(accepted) || !accepted)
                    throw new WorkbenchError('EVAL_CANCELLED', 'Evaluation cancelled');
            }
            const rendering = {
                resultPath: join(home, 'evals', id, 'result.json'),
                colors: palette(
                    output.interactive &&
                        process.env.NO_COLOR === undefined &&
                        process.env.TERM !== 'dumb'
                ),
            };
            if (args.calibrate) {
                const calibration = await suite.calibrate(selection);
                const document = {
                    id,
                    pin,
                    plan,
                    calibration,
                    ...(costGuard.stopped
                        ? { stopped_cost_unknown: true as const }
                        : {}),
                };
                await store.write(id, document);
                output.text(
                    args.json
                        ? JSON.stringify(document)
                        : new EvalRender(document, rendering).text()
                );
                if (calibration.some((entry) => !entry.passed)) process.exitCode = 1;
            } else {
                const result = await suite.run(selection);
                const document = {
                    id,
                    pin,
                    plan,
                    cap_reached: result.capReached,
                    ...(result.stopped_cost_unknown
                        ? { stopped_cost_unknown: true as const }
                        : {}),
                    trials: result.trials,
                    summary: new EvalReport(result.trials, models).summarize(),
                };
                await store.write(id, document);
                output.text(
                    args.json
                        ? JSON.stringify(document)
                        : new EvalRender(document, rendering).text()
                );
                if (
                    result.trials.some(
                        (entry) =>
                            entry.infra_failure &&
                            !result.trials.some(
                                (retry) =>
                                    retry.case === entry.case &&
                                    retry.arm === entry.arm &&
                                    retry.model === entry.model &&
                                    retry.trial === entry.trial &&
                                    !retry.infra_failure &&
                                    retry.passed !== null &&
                                    retry.score !== null
                            )
                    )
                )
                    process.exitCode = 1;
            }
        } finally {
            await packages.cleanup();
        }
    }
}
