import { stripVTControlCharacters } from 'node:util';
import {
    ActiveModelCatalog,
    type AuthenticatedModelRoute,
    type ModelRoute,
    ModelRouter,
    type ResolvedRunnerConfiguration,
} from '../models/index.js';
import { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRunner, Runner } from '../runners/runner.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type { ResolvedWorkbench } from '../types.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import type { AuthOption, NativeSignIn, ResolvedAuth } from './contracts.js';
import { AuthenticationRequiredError } from './error.js';
import { AuthKeys } from './keys.js';
import { LoginPlaces } from './places.js';
import { assertNativeRuntime, nativeRuntime } from './runtime.js';

export interface RunAuthOptions {
    workbench: ResolvedWorkbench;
    runtime: PreparedRuntime;
    runner: PreparedRunner;
    environment: Record<string, string | undefined>;
    home?: string;
    runners?: Pick<RunnerRegistry, 'resolve'>;
}

export interface RunnerAuthenticationStatus {
    model: string;
    ready: boolean;
    authenticatedProviders: string[];
    connections: AuthenticatedModelRoute[];
    routes: Array<ModelRoute & { authenticated: boolean }>;
    advice: string;
    kind?: 'key' | 'native';
    variable?: string;
    reason: string;
    configuration?: ResolvedRunnerConfiguration;
}

/** Resolves exactly one invocation's credentials, without saved route preferences. */
export class RunAuth {
    readonly #options: RunAuthOptions;
    readonly #router = new ModelRouter(ActiveModelCatalog.current());
    readonly #harness: Runner;
    readonly #keys: AuthKeys | undefined;
    readonly #runners: Pick<RunnerRegistry, 'resolve'>;

    constructor(options: RunAuthOptions) {
        this.#options = options;
        this.#runners = options.runners ?? RunnerRegistry.standard();
        this.#harness = this.#runners.resolve(options.workbench.manifest.runner);
        this.#keys = options.home ? new AuthKeys(options.home) : undefined;
    }

    candidates(): AuthenticatedModelRoute[] {
        return this.#router
            .routes(this.#options.workbench)
            .flatMap((route) =>
                this.#harness.connection.candidates(route, this.#router.catalog)
            );
    }

    options(auth?: string): AuthOption[] {
        const options: AuthOption[] = [];
        if (
            (!auth || auth === 'native') &&
            nativeRuntime(this.#options.runtime.name) &&
            this.#harness.signIn &&
            this.candidates().some(
                (candidate) => candidate.authenticationMethod !== 'api'
            )
        )
            options.push({ kind: 'native', runner: this.#harness.name });
        if (auth !== 'native') {
            for (const route of this.#router.routes(this.#options.workbench)) {
                if (auth && auth !== route.provider) continue;
                if (
                    !this.candidates().some(
                        (candidate) =>
                            candidate.provider === route.provider &&
                            (!candidate.authenticationMethod ||
                                candidate.authenticationMethod === 'api')
                    )
                )
                    continue;
                for (const variable of this.#router.catalog.providers[route.provider]
                    ?.env ?? [])
                    options.push({ kind: 'key', provider: route.provider, variable });
            }
        }
        return options;
    }

    async signIn(signal?: AbortSignal): Promise<NativeSignIn> {
        const { runtime, runner } = this.#options;
        assertNativeRuntime(runtime.name);
        const driver = this.#harness.signIn;
        if (!driver) throw this.#missing('Native sign-in is missing', 'native');
        const native = this.candidates().filter(
            (candidate) => candidate.authenticationMethod !== 'api'
        );
        const maker = native.filter(
            (candidate) =>
                candidate.provider ===
                this.#options.workbench.manifest.model.id.split('/')[0]
        );
        const candidates = maker.length ? maker : native;
        const delegated = this.#harness.connection.delegated;
        const candidate =
            candidates.find(
                (route) => route.nativeProvider === delegated?.nativeProvider
            ) ?? candidates[0];
        if (!candidate) throw this.#missing('Native sign-in is missing', 'native');
        for (const provider of Object.values(this.#router.catalog.providers))
            for (const name of provider.env) delete runtime.environment[name];
        return driver({
            runtime,
            runner,
            nativeProvider: candidate.nativeProvider,
            ...(signal ? { signal } : {}),
        });
    }

    assertAllowed(auth: string): void {
        RunAuth.assertAllowed(this.#options.workbench, auth);
    }

    static assertAllowed(workbench: ResolvedWorkbench, auth: string): void {
        if (auth === 'native') assertNativeRuntime(selectedRuntime(workbench).name);
        const routes = new ModelRouter(ActiveModelCatalog.current()).routes(workbench);
        if (auth === 'native' || routes.some((route) => route.provider === auth))
            return;
        throw new Error(
            `${workbench.manifest.name} does not allow auth ${auth}: ${workbench.manifest.model.id} is routed through ${routes.map((route) => route.provider).join(', ')}`
        );
    }

    /**
     * Points a local or Docker run at the person's login place, and binds
     * required provider variables from the same key source runs use.
     */
    static bindEnvironment(
        workbench: ResolvedWorkbench,
        inherited: Record<string, string | undefined>,
        home?: string
    ): Record<string, string | undefined> {
        if (!home) return inherited;
        const environment = new LoginPlaces(home).bind(
            inherited,
            RunnerRegistry.standard().find(workbench.manifest.runner),
            selectedRuntime(workbench).name
        );
        const missing = Object.entries(workbench.manifest.env).filter(
            ([name, requirement]) => requirement.required && !environment[name]?.trim()
        );
        if (!missing.length) return environment;
        const modelNames = new Set(
            new ModelRouter(ActiveModelCatalog.current()).providerEnvironmentNames(
                workbench
            )
        );
        const keys = new AuthKeys(home);
        const bound = { ...environment };
        for (const [name] of missing) {
            if (!modelNames.has(name)) continue;
            const key = keys.key(name, environment);
            if (key) bound[name] = key;
        }
        return bound;
    }

    advice(auth?: string): string {
        if (auth && auth !== 'native')
            return this.#router.catalog.providers[auth]?.env.length
                ? `Run wb auth key ${auth}`
                : `The ${auth} route has no catalog key variable. Use --auth native with ${this.#harness.displayName}'s own sign-in`;
        const connection = this.#harness.connection;
        const signIn = this.#harness.signIn
            ? `Run wb auth signin ${this.#harness.name}`
            : connection.manualSignIn;
        const provider = this.#router
            .routes(this.#options.workbench)
            .find(
                (route) => this.#router.catalog.providers[route.provider]?.env.length
            )?.provider;
        const owner = this.#delegatedOwner();
        const delegated = owner
            ? `, or ${owner.connection.manualSignIn?.replace(/^Run /, 'run ') ?? `sign in to ${owner.displayName}`}`
            : '';
        return auth === 'native'
            ? `${signIn}${delegated}`
            : `${signIn}${delegated}${provider ? `, or run wb auth key ${provider}` : ''}`;
    }

    async inspect(auth?: string): Promise<RunnerAuthenticationStatus> {
        let selected: ResolvedAuth | undefined;
        try {
            selected = await this.resolve(auth);
        } catch (error) {
            if (!(error instanceof AuthenticationRequiredError)) throw error;
        }
        return {
            model: this.#options.workbench.manifest.model.id,
            ready: Boolean(selected),
            authenticatedProviders: selected ? [selected.provider] : [],
            connections: selected
                ? [
                      {
                          provider: selected.provider,
                          nativeProvider: selected.nativeProvider,
                          nativeModel: selected.configuration.nativeModel,
                          authenticationMethod:
                              selected.configuration.authenticationMethod ??
                              selected.kind,
                      },
                  ]
                : [],
            routes: this.#router.routes(this.#options.workbench).map((route) => ({
                ...route,
                authenticated: route.provider === selected?.provider,
            })),
            advice: this.advice(auth),
            reason:
                selected?.kind === 'native'
                    ? 'An existing native sign-in covers the model'
                    : selected
                      ? `${auth ? 'The requested key is available' : 'No native sign-in covers the model; this is the first available key in model-maker, OpenRouter, declared-route order'} (${selected.variable})`
                      : 'No allowed native sign-in or provider key is available',
            ...(selected ? { kind: selected.kind } : {}),
            ...(selected?.kind === 'key' ? { variable: selected.variable } : {}),
            ...(selected ? { configuration: selected.configuration } : {}),
        };
    }

    async resolve(auth?: string, kind?: 'key'): Promise<ResolvedAuth> {
        if (auth === 'native') assertNativeRuntime(this.#options.runtime.name);
        if (auth !== undefined) this.assertAllowed(auth);
        if (!kind && (!auth || auth === 'native')) {
            const native = await this.#native();
            if (native)
                return this.#result(native, {
                    kind: 'native',
                    authenticationMethod: native.authenticationMethod ?? 'native',
                });
            if (auth === 'native')
                throw this.#missing('Native sign-in is missing', auth);
        }
        const routes = this.#router.routes(this.#options.workbench);
        const maker = this.#options.workbench.manifest.model.id.split('/')[0];
        const providers = auth
            ? [auth]
            : [
                  ...new Set([
                      maker,
                      'openrouter',
                      ...routes.map((route) => route.provider),
                  ]),
              ];
        for (const provider of providers) {
            if (!provider || !routes.some((route) => route.provider === provider))
                continue;
            const candidate = this.candidates().find(
                (route) =>
                    route.provider === provider &&
                    (!route.authenticationMethod ||
                        route.authenticationMethod === 'api')
            );
            if (!candidate) continue;
            const variables = this.#router.catalog.providers[provider]?.env ?? [];
            const inherited = variables.filter((name) =>
                this.#options.environment[name]?.trim()
            );
            for (const variable of inherited.length ? inherited : variables) {
                const value =
                    this.#options.environment[variable]?.trim() ||
                    this.#keys?.key(variable, {});
                if (!value) continue;
                this.#options.runtime.environment[variable] = value;
                return this.#result(
                    { ...candidate, authenticationMethod: 'api' },
                    { kind: 'key', variable }
                );
            }
        }
        throw this.#missing(
            auth
                ? `Auth ${auth} is not available`
                : 'No authenticated route is available',
            auth
        );
    }

    #result(
        route: AuthenticatedModelRoute,
        kind:
            | { kind: 'key'; variable: string }
            | { kind: 'native'; authenticationMethod: string }
    ): ResolvedAuth {
        const configuration = {
            ...this.#router.resolve({
                workbench: this.#options.workbench,
                authenticatedRoutes: [route],
                requireAuthentication: true,
            }),
            authenticationKind: kind.kind,
        };
        const modelVariables = Object.values(this.#router.catalog.providers).flatMap(
            (provider) => provider.env
        );
        for (const name of modelVariables) {
            if (kind.kind !== 'key' || name !== kind.variable)
                delete this.#options.runtime.environment[name];
        }
        if (kind.kind === 'key') {
            for (const name of Object.keys(
                this.#harness.credentials?.environment('') ?? {}
            ))
                delete this.#options.runtime.environment[name];
        }
        return {
            ...kind,
            provider: route.provider,
            nativeProvider: route.nativeProvider,
            configuration,
        };
    }

    async #native(): Promise<AuthenticatedModelRoute | undefined> {
        const { runtime, runner } = this.#options;
        if (!nativeRuntime(runtime.name)) return undefined;
        // Provider variables cannot turn a key into a native sign-in during a probe.
        const nativeInvocation = runner.native(
            runtime,
            this.#harness.connection.probe.command
        );
        const invocation = { ...nativeInvocation, env: { ...nativeInvocation.env } };
        for (const provider of Object.values(this.#router.catalog.providers)) {
            for (const name of provider.env) delete invocation.env[name];
        }
        const result = await runtime
            .execute(invocation, { network: 'none', readOnly: true })
            .catch(() => undefined);
        if (result?.code === 0) {
            const found = this.#harness.connection.probe.authenticated(
                stripVTControlCharacters(`${result.stdout}\n${result.stderr}`),
                this.candidates()
            );
            const native = found[0];
            if (native) return native;
        }
        const declaration = this.#harness.connection.delegated;
        const delegated = this.candidates().find(
            (route) => route.nativeProvider === declaration?.nativeProvider
        );
        const owner = this.#delegatedOwner();
        if (delegated && declaration?.runtimes.includes(runtime.name) && owner) {
            const nativeProbe = runner.native(runtime, owner.connection.probe.command);
            const probe = { ...nativeProbe, env: { ...nativeProbe.env } };
            for (const provider of Object.values(this.#router.catalog.providers)) {
                for (const name of provider.env) delete probe.env[name];
            }
            const result = await runtime
                .execute(probe, { network: 'none', readOnly: true })
                .catch(() => undefined);
            if (
                result?.code === 0 &&
                owner.connection.probe
                    .authenticated(
                        stripVTControlCharacters(`${result.stdout}\n${result.stderr}`),
                        owner.connection.candidates(
                            {
                                provider: delegated.provider,
                                model: delegated.nativeModel,
                                value: `${delegated.provider}/${delegated.nativeModel}`,
                            },
                            this.#router.catalog
                        )
                    )
                    .some((route) => route.authenticationMethod === 'oauth')
            )
                return delegated;
        }
        return undefined;
    }

    #delegatedOwner(): Runner | undefined {
        const declaration = this.#harness.connection.delegated;
        if (
            !declaration ||
            !this.candidates().some(
                (route) => route.nativeProvider === declaration.nativeProvider
            )
        )
            return undefined;
        try {
            return this.#runners.resolve(declaration.runner);
        } catch {
            return undefined;
        }
    }

    #missing(reason: string, auth?: string): AuthenticationRequiredError {
        return new AuthenticationRequiredError(
            `${reason} for ${this.#options.workbench.manifest.model.id}. ${this.advice(auth)}.`
        );
    }
}
