import { YAML } from 'bun';
import { ActiveModelCatalog, ModelRouter } from '../models/index.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RuntimeSmoke, type RuntimeSmokeOptions } from '../runtimes/smoke.js';
import type { WorkbenchManifest } from '../types.js';
import { WorkbenchEnvironment } from '../workbench/environment.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import type { EvalDefinition, EvalSetup } from './core/contracts.js';
import { WorkbenchError } from './core/error.js';
import type { EvalPackage, EvalPackages } from './core/packages.js';
import { EvalPlain } from './core/plain.js';
import type { EvalInspection, EvalPlanningHost } from './core/planner.js';
import { evalRuntime } from './runtime.js';
import { EvalStaging } from './staging.js';

/** The local, read-only preflight boundary. It never starts a model session. */
export class EvalHost implements EvalPlanningHost {
    private judgeSource: EvalPackage | undefined;
    private readonly environments = new WeakMap<
        EvalPackage,
        Record<string, string | undefined>
    >();
    private readonly runners = RunnerRegistry.standard();
    private readonly catalog = ActiveModelCatalog.current();
    private readonly acceptedOverrides = new Set<string>();
    private readonly expectedRoutes = new WeakMap<
        EvalPackage,
        EvalInspection['route']
    >();

    constructor(
        private readonly packages: EvalPackages,
        private readonly staging: EvalStaging,
        private readonly home: string,
        private readonly overrides: Awaited<ReturnType<WorkbenchEnvironment['load']>>,
        private readonly smoke = (options: RuntimeSmokeOptions) =>
            new RuntimeSmoke(options).check()
    ) {}

    digest(source: EvalPackage): Promise<string> {
        return EvalStaging.digest(source);
    }

    async inspect(
        source: EvalPackage,
        runtime: string,
        modelSwap = false
    ): Promise<EvalInspection> {
        const workbench = evalRuntime(await this.staging.materialize(source), runtime);
        if (modelSwap) {
            for (const route of source.manifest.model.routes ?? []) {
                const expected =
                    this.catalog.models[source.manifest.model.id]?.routes[
                        route.provider
                    ];
                if (
                    expected === undefined ||
                    (route.model !== undefined && expected !== route.model)
                )
                    throw new Error(
                        `Provider ${route.provider} does not serve model ${source.manifest.model.id}`
                    );
            }
        }
        const allowed = new Set([
            ...Object.keys(workbench.manifest.env),
            ...new ModelRouter(this.catalog).providerEnvironmentNames(workbench),
            ...this.runners.resolve(workbench.manifest.runner)
                .nativeCredentialVariables,
        ]);
        for (const name of allowed) this.acceptedOverrides.add(name);
        const environment = new WorkbenchEnvironment(this.runners).bind(workbench, {
            file: this.overrides.file,
            explicit: new Map(
                [...this.overrides.explicit].filter(([name]) => allowed.has(name))
            ),
        });
        this.environments.set(source, environment);
        let pinned: string | undefined;
        const result = await this.smoke({
            workbench,
            home: this.home,
            environment,
            workspaceDirectory: workbench.repositoryDirectory,
            onPrepared: (preparation) => {
                pinned = preparation?.immutableReference;
            },
        });
        if (selectedRuntime(workbench).name !== 'local' && !pinned)
            throw new WorkbenchError(
                'EVAL_PIN_MISSING',
                'Runtime did not pin the setup image'
            );
        const route = result.authentication.configuration;
        if (!result.authentication.ready || !route)
            throw new WorkbenchError(
                'EVAL_SETUP_ROUTE_UNAVAILABLE',
                `No authenticated route is available for ${workbench.manifest.model.id}. Run wb connect --harness ${workbench.manifest.runner} --runtime ${runtime}, or pass the provider key with --env-file`
            );
        const expected = this.expectedRoutes.get(source);
        if (
            expected &&
            (expected.provider !== route.provider ||
                expected.nativeProvider !== route.nativeProvider ||
                expected.nativeModel !== route.nativeModel ||
                expected.authenticationMethod !== route.authenticationMethod)
        )
            throw new WorkbenchError(
                'EVAL_PIN_CHANGED',
                'Isolated model configuration cannot preserve its authenticated route'
            );
        return {
            route: {
                provider: route.provider,
                nativeProvider: route.nativeProvider,
                nativeModel: route.nativeModel,
                ...(route.authenticationMethod
                    ? { authenticationMethod: route.authenticationMethod }
                    : {}),
            },
            ...(pinned ? { image: pinned } : {}),
        };
    }

    checkOverrides(): void {
        for (const name of this.overrides.explicit.keys())
            if (!this.acceptedOverrides.has(name))
                throw new WorkbenchError(
                    'EVAL_OPTIONS_INVALID',
                    `Environment override is not supported by any selected setup: ${name}`
                );
    }

    async plain(
        setup: Extract<EvalSetup, { runner: string }>,
        runtime: string
    ): Promise<EvalPackage> {
        const plain = new EvalPlain(this.packages, this.catalog, YAML.stringify);
        const source = plain.source(setup, runtime);
        const runner = this.runners.resolve(setup.runner);
        const route = await this.inspect(source, runtime);
        const result = await plain.build(source, setup, runner, runtime, {
            provider: route.route.nativeProvider,
            model: route.route.nativeModel,
            connection: route.route.provider,
        });
        this.expectedRoutes.set(result, route.route);
        return result;
    }

    get judgePackage(): EvalPackage {
        if (!this.judgeSource) throw new Error('Preflight the judge first');
        return this.judgeSource;
    }

    get judgeEnvironment(): Record<string, string | undefined> {
        const environment = this.environments.get(this.judgePackage);
        if (!environment) throw new Error('Preflight the judge first');
        return environment;
    }

    environment(source: EvalPackage): Record<string, string | undefined> {
        const environment = this.environments.get(source);
        if (!environment) throw new Error('Preflight the setup first');
        return environment;
    }

    async judge(
        model: string,
        runtime: string,
        config?: EvalDefinition['judge']
    ): Promise<EvalInspection> {
        const self = this.packages.self;
        const setup = {
            runner: config?.runner ?? self.manifest.runner,
            model,
            ...(config?.image ? { image: config.image } : {}),
        };
        const plain = new EvalPlain(this.packages, this.catalog, YAML.stringify);
        const source = plain.source(setup, runtime, true);
        const original = await this.inspect(source, runtime);
        const runner = this.runners.resolve(source.manifest.runner);
        const pinned = { ...source, manifest: this.pinned(source, runtime, original) };
        const isolated = await plain.build(
            pinned,
            setup,
            runner,
            runtime,
            {
                provider: original.route.nativeProvider,
                model: original.route.nativeModel,
                connection: original.route.provider,
            },
            true
        );
        this.expectedRoutes.set(isolated, original.route);
        const inspection = await this.inspect(isolated, runtime);
        this.judgeSource = isolated;
        return inspection;
    }

    /** The judge's package keeps no build files, so it names the image already checked. */
    private pinned(
        source: EvalPackage,
        runtime: string,
        { image }: EvalInspection
    ): WorkbenchManifest {
        if (!image || runtime === 'local') return source.manifest;
        const { manifest } = source;
        return {
            ...manifest,
            ...(manifest.runtimes
                ? {
                      runtimes: {
                          ...manifest.runtimes,
                          [runtime]: { ...manifest.runtimes[runtime], image },
                      },
                  }
                : { image }),
        };
    }
}
