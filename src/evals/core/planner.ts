import type { ResolvedRunnerConfiguration } from '../../models/routing.js';
import { declaredRuntimes } from '../../workbench/runtimes.js';
import { EvalRepositoryAccess } from './access.js';
import type { EvalDefinition, EvalSetup } from './contracts.js';
import { WorkbenchError } from './error.js';
import { EvalLeakLint } from './leaks.js';
import { EvalOrder } from './order.js';
import type { EvalPackage } from './packages.js';
import type { EvalResolution, EvalResolvedSetup } from './resolution.js';
import { type EvalOverrides, EvalSelection } from './selection.js';
import type { EvalStarting } from './starting.js';

export interface EvalInspection {
    runnerVersion?: string;
    route: Pick<
        ResolvedRunnerConfiguration,
        'provider' | 'nativeProvider' | 'nativeModel' | 'authenticationMethod'
    >;
    image?: string;
}

export interface EvalPlanningHost {
    checkOverrides?(): void;
    plain(
        setup: Extract<EvalSetup, { runner: string }>,
        runtime: string
    ): Promise<EvalPackage>;
    inspect(
        source: EvalPackage,
        runtime: string,
        modelSwap?: boolean
    ): Promise<EvalInspection>;
    judge(
        model: string,
        runtime: string,
        config?: EvalDefinition['judge']
    ): Promise<EvalInspection>;
    digest(source: EvalPackage): Promise<string>;
}

export interface EvalBuiltSetup extends EvalResolvedSetup {
    record: EvalResolvedSetup['source'] &
        EvalInspection & {
            digest: string;
            runner: string;
            model: string;
            swaps: EvalResolvedSetup['swaps'];
        };
}

/** Builds and checks the complete comparison before exposing a confirmed plan. */
export class EvalPlanner {
    constructor(
        private readonly definition: EvalDefinition,
        private readonly resolution: EvalResolution,
        private readonly host: EvalPlanningHost,
        private readonly starting?: EvalStarting
    ) {}

    async build(runtime: string, overrides: EvalOverrides = {}) {
        const selection = new EvalSelection(this.definition, overrides);
        const access = new EvalRepositoryAccess(selection.cases);
        if (access.restricted && !this.starting)
            throw new WorkbenchError(
                'EVAL_REPOSITORY_UNAVAILABLE',
                'Repository cases require an injected commit source before planning'
            );
        const starting = await this.starting?.resolve(selection.cases);
        const defaults = await this.resolution.defaults(this.definition);
        const setups: EvalBuiltSetup[] = [];
        const failures: string[] = [];
        const prompts = this.definition.cases.flatMap((entry) =>
            'steps' in entry ? entry.steps.map((step) => step.prompt) : [entry.prompt]
        );
        for (const [name, setup] of selection.setups(
            defaults.setups,
            defaults.baseline
        )) {
            try {
                if (setup.team)
                    throw new WorkbenchError(
                        'EVAL_TEAMS_UNSUPPORTED',
                        "teams aren't supported yet; remove team"
                    );
                const resolved: EvalResolvedSetup =
                    'workbench' in setup
                        ? await this.resolution.workbench(name, setup)
                        : {
                              name,
                              source: { kind: 'plain', reference: setup.runner },
                              swaps: setup.runner_config
                                  ? { runner_config: setup.runner_config }
                                  : {},
                              package: await this.host.plain(setup, runtime),
                          };
                if (!declaredRuntimes(resolved.package.manifest)[runtime])
                    throw new WorkbenchError(
                        'EVAL_RUNTIME_UNSUPPORTED',
                        `Runtime ${runtime} is not declared; add it to the package or choose --runtime`
                    );
                EvalLeakLint.checkPackage(resolved.package, prompts);
                access.check(resolved);
                const inspection = await this.host.inspect(
                    resolved.package,
                    runtime,
                    resolved.modelChanged
                );
                setups.push({
                    ...resolved,
                    record: {
                        ...resolved.source,
                        ...inspection,
                        digest: await this.host.digest(resolved.package),
                        runner: resolved.package.manifest.runner,
                        model: resolved.package.manifest.model.id,
                        swaps: resolved.swaps,
                    },
                });
            } catch (error) {
                failures.push(
                    `${name}: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }
        let judge: EvalInspection | undefined;
        if (selection.judgeSessions && this.definition.judge) {
            try {
                judge = await this.host.judge(
                    this.definition.judge.model,
                    runtime,
                    this.definition.judge
                );
            } catch (error) {
                failures.push(
                    `judge: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }
        try {
            this.host.checkOverrides?.();
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
        }
        if (failures.length)
            throw new WorkbenchError(
                'EVAL_SETUP_PREFLIGHT_FAILED',
                `Eval setups cannot run:\n${failures.map((failure) => `  ${failure}`).join('\n')}`
            );
        const order = new EvalOrder(
            selection.cases,
            setups.map((setup) => setup.name),
            selection.trials
        );
        const attempts = selection.cases.length * selection.trials;
        const judgeSessions =
            selection.judgeSessions * selection.trials * setups.length;
        if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(judgeSessions))
            throw new WorkbenchError(
                'EVAL_OPTIONS_INVALID',
                'Session count is too large'
            );
        return {
            setups,
            order,
            starting,
            baseline: defaults.baseline,
            reason: defaults.reason,
            cases: selection.cases.map((entry) => entry.name),
            trials: selection.trials,
            attemptsPerSetup: attempts,
            totalAgentRuns: order.sessions,
            judgeSessions,
            localRepositoryAccess: runtime === 'local' && access.restricted,
            parallel: selection.parallel,
            maxCost: selection.maxCost,
            runtime,
            judge,
            judgeModel: judge ? this.definition.judge?.model : undefined,
        };
    }
}
