import type { ResolvedRunnerConfiguration } from '../../../models/routing.js';
import { declaredRuntimes } from '../../../workbench/runtimes.js';
import { WorkbenchError } from '../error.js';
import { EvalLeakLint } from '../leaks.js';
import { EvalV2RepositoryAccess } from './access.js';
import type { EvalV2Definition, EvalV2Setup } from './contracts.js';
import { EvalV2Order } from './order.js';
import type { EvalV2Package } from './packages.js';
import type { EvalV2Resolution, EvalV2ResolvedSetup } from './resolution.js';
import { type EvalV2Overrides, EvalV2Selection } from './selection.js';
import type { EvalV2Starting } from './starting.js';

export interface EvalV2Inspection {
    runnerVersion?: string;
    route: Pick<
        ResolvedRunnerConfiguration,
        'provider' | 'nativeProvider' | 'nativeModel' | 'authenticationMethod'
    >;
    image?: string;
}

export interface EvalV2PlanningHost {
    checkOverrides?(): void;
    plain(
        setup: Extract<EvalV2Setup, { runner: string }>,
        runtime: string
    ): Promise<EvalV2Package>;
    inspect(
        source: EvalV2Package,
        runtime: string,
        modelSwap?: boolean
    ): Promise<EvalV2Inspection>;
    judge(
        model: string,
        runtime: string,
        config?: EvalV2Definition['judge']
    ): Promise<EvalV2Inspection>;
    digest(source: EvalV2Package): Promise<string>;
}

export interface EvalV2BuiltSetup extends EvalV2ResolvedSetup {
    record: EvalV2ResolvedSetup['source'] &
        EvalV2Inspection & {
            digest: string;
            runner: string;
            model: string;
            swaps: EvalV2ResolvedSetup['swaps'];
        };
}

/** Builds and checks the complete comparison before exposing a confirmed plan. */
export class EvalV2Planner {
    constructor(
        private readonly definition: EvalV2Definition,
        private readonly resolution: EvalV2Resolution,
        private readonly host: EvalV2PlanningHost,
        private readonly starting?: EvalV2Starting
    ) {}

    async build(runtime: string, overrides: EvalV2Overrides = {}) {
        const selection = new EvalV2Selection(this.definition, overrides);
        const access = new EvalV2RepositoryAccess(selection.cases);
        if (access.restricted && !this.starting)
            throw new WorkbenchError(
                'EVAL_REPOSITORY_UNAVAILABLE',
                'Repository cases require an injected commit source before planning'
            );
        const starting = await this.starting?.resolve(selection.cases);
        const defaults = await this.resolution.defaults(this.definition);
        const setups: EvalV2BuiltSetup[] = [];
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
                const resolved: EvalV2ResolvedSetup =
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
        let judge: EvalV2Inspection | undefined;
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
        const order = new EvalV2Order(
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
