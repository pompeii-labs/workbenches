import type { RunnerSignInDriver } from '../auth/contracts.js';
import type {
    AuthenticatedModelRoute,
    ModelCatalogHarnessProviderRoute,
    ModelCatalogSnapshot,
    ModelRoute,
    ResolvedRunnerConfiguration,
} from '../models/index.js';
import type { WorkbenchEventDraft } from '../runs/events.js';
import type {
    PreparedRuntime,
    RuntimeAsset,
    RuntimeRunnerContract,
} from '../runtimes/contracts.js';
import type { ResolvedWorkbench, RunnerInvocation } from '../types.js';
import type {
    RunnerSession,
    RunnerSessionAdapter,
    RunnerSessionContext,
    RunnerSessionHost,
    RunnerSessionProgress,
} from './session.js';

export interface RunnerSummary {
    finalText: string;
    turnCompleted: boolean;
    completionReason?: string;
    failureMessage?: string;
}

export interface RunnerEventNormalizer {
    consume(value: unknown): { events: WorkbenchEventDraft[] };
    summary(): RunnerSummary;
}

export interface PreparedRunner {
    readonly name: string;
    readonly failureLabel: string;
    readonly assets: RuntimeAsset[];
    build(
        runtime: PreparedRuntime,
        task: string,
        configuration: ResolvedRunnerConfiguration
    ): RunnerInvocation;
    native(runtime: PreparedRuntime, command: string[]): RunnerInvocation;
    publicInvocation(invocation: RunnerInvocation): Record<string, unknown>;
    events(): RunnerEventNormalizer;
    startSession(
        runtime: PreparedRuntime,
        options: PreparedRunnerSessionOptions
    ): Promise<RunnerSession>;
    cleanup(): Promise<void>;
}

export interface PreparedRunnerSessionOptions {
    progress?: RunnerSessionProgress;
    configuration: ResolvedRunnerConfiguration;
    host: RunnerSessionHost;
    session?: RunnerSessionContext;
}

/** The native credential file a runner reads inside a credential root. */
export interface RunnerCredentials {
    /** The file's path relative to the credential root. */
    file: string;
    /** The entry type an API key is stored as. */
    apiKeyEntryType: string;
    /** Providers stored as variables in an `env` object instead of an auth map. */
    providerVariables?: Readonly<Record<string, string>>;
    /** The harness reads a stored entry before provider variables, so the entry decides alone. */
    storeFirst: boolean;
    /** The environment that points the harness at a mounted credential root. */
    environment(root: string): Record<string, string>;
    /**
     * Whether a container can use the login the harness keeps on this host
     * platform. Where it cannot, Docker runs get a login place of their own.
     */
    sharedWithContainers?(platform: NodeJS.Platform): boolean;
}

/** How a runner lists the credentials it holds inside a runtime. */
export interface RunnerCredentialProbe {
    /** The native command that lists them. It runs read-only without network. */
    command: string[];
    /** A failed listing fails inspection even when other routes are ready directly. */
    failsClosed: boolean;
    /** The candidates the listing authenticates. The listing is its output with terminal control removed. */
    authenticated(
        listing: string,
        candidates: AuthenticatedModelRoute[]
    ): AuthenticatedModelRoute[];
    /** What the listing says the person is signed in with, for status; nothing when signed out. */
    summary(listing: string): string | undefined;
    /** What else the listing needs on a host to read only one login place, given an empty scratch directory. */
    statusEnvironment?(place: string, scratch: string): Record<string, string>;
}

/** How authentication inspection reaches a runner's model providers. */
export type RunnerConnection = RunnerProviderAccess & RunnerSignIn;

/**
 * How a subscription is signed in: a command-line login on the host, or, for a
 * runner without one, what the user does in the runner itself.
 */
export interface RunnerSignIn {
    manualSignIn: string;
}

/** The providers a runner reaches, and how it reports and finishes their sign-in. */
export interface RunnerProviderAccess {
    /** A native route whose sign-in belongs to another registered runner. */
    delegated?: { runner: string; nativeProvider: string; runtimes: readonly string[] };
    /** The runner's provider capabilities from the catalog, or its built-in ones. */
    capabilities(
        catalog: ModelCatalogSnapshot
    ): Record<string, ModelCatalogHarnessProviderRoute[]>;
    /** The native connections a manifest route can use. */
    candidates(
        route: ModelRoute,
        catalog: ModelCatalogSnapshot
    ): AuthenticatedModelRoute[];
    /** A packaged runner config can define providers the catalog lacks, which are then ready directly. */
    packagedProviders: boolean;
    probe: RunnerCredentialProbe;
}

export type RunnerEvalConfigurationResult =
    | { kind: 'none' | 'unsupported' }
    | {
          kind: 'configuration';
          path: string;
          connection: boolean;
          permissions: boolean;
      };

export interface RunnerEvalConfiguration {
    /**
     * Allows every tool for a plain comparison on an isolated machine, unless
     * `source` states its own permission rules. Returns the configuration to use.
     */
    unattended?(
        source: string | undefined,
        destination: string
    ): Promise<string | undefined>;
    /** Binds the same isolation policy to another host's file source. */
    forFiles?(files: import('./types.js').RunnerFiles): RunnerEvalConfiguration;
    /** Whether this native release also loads the person's global config locally. */
    localGlobalConfigApplies?(
        version: string,
        environment: Record<string, string | undefined>
    ): Promise<boolean>;
    stage(
        source: string,
        destination: string,
        route: { provider: string; model: string },
        options?: { permissions: boolean }
    ): Promise<RunnerEvalConfigurationResult>;
}

export abstract class Runner {
    /** Separates model connectivity and optional native permission rules from expertise. */
    readonly evalConfiguration?: RunnerEvalConfiguration | undefined;
    abstract readonly name: string;
    /** The harness name as people read it. */
    abstract readonly displayName: string;
    abstract readonly session: RunnerSessionAdapter;
    /** The harness CLI a runtime must provide, found on its `PATH`. */
    abstract readonly executable: string;
    /** The shape a package's `runner_config` must have: a file, a directory, or either. */
    abstract readonly runnerConfig: 'file' | 'directory' | 'either';
    /** The harness holds its session open over piped standard input. */
    abstract readonly standardInput: boolean;
    /** The runner's native credential file. Without it Workbench keeps no credentials for it. */
    readonly credentials?: RunnerCredentials | undefined;
    /** Starts the runner's native login over ordinary piped process input. */
    readonly signIn?: RunnerSignInDriver | undefined;
    /** The oldest release of the harness CLI this runner works with, when an older one is known to fail. */
    readonly minimumVersion?: string | undefined;
    /** How runs, view and smoke reach the runner's model providers. */
    abstract readonly connection: RunnerConnection;

    abstract prepare(
        workbench: ResolvedWorkbench,
        environment: Record<string, string | undefined>
    ): Promise<PreparedRunner>;

    /** What a runtime needs to know to launch this runner. */
    runtimeContract(): RuntimeRunnerContract {
        const credentials = this.credentials;
        return {
            executable: this.executable,
            standardInput: this.standardInput,
            ...(credentials
                ? {
                      credentialEnvironment: (root: string) =>
                          credentials.environment(root),
                  }
                : {}),
        };
    }
}

export function assertRunnerConfiguration(
    workbench: ResolvedWorkbench,
    configuration: ResolvedRunnerConfiguration
): void {
    if (configuration.runner !== workbench.manifest.runner) {
        throw new Error(
            `Effective runner ${configuration.runner} does not match Workbench runner ${workbench.manifest.runner}`
        );
    }
}
