import { join } from 'node:path';
import { RunnerCredentialStore } from '../connections/credentials.js';
import { delegatedMethod } from '../connections/delegated.js';
import { AuthenticationRequiredError } from '../connections/error.js';
import { ConnectionInspector } from '../connections/inspector.js';
import {
    ConnectionStore,
    type RunnerConnectionSelection,
} from '../connections/store.js';
import type { RepositoryCheckoutStore } from '../database/checkouts.js';
import {
    ActiveModelCatalog,
    connectAdvice,
    connectCommand,
    ModelRouter,
    type ResolvedRunnerConfiguration,
} from '../models/index.js';
import { OutcomeApplier } from '../outcomes/apply.js';
import type { OutcomeCompleteness, RunOutcome } from '../outcomes/contracts.js';
import { OutcomeLifecycle } from '../outcomes/lifecycle.js';
import { OutcomeStore } from '../outcomes/store.js';
import { PreviewChannel } from '../previews/channel.js';
import {
    type RepositoryBinding,
    RepositoryCredentials,
    RepositoryWorkspace,
} from '../repositories/index.js';
import { RepositoryRetention } from '../repositories/retention.js';
import { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRunner } from '../runners/runner.js';
import type { RunnerSessionContext } from '../runners/session.js';
import type {
    PreparedRuntime,
    RuntimeAsset,
    RuntimeInfrastructureMetadata,
} from '../runtimes/contracts.js';
import type { RuntimeRegistry } from '../runtimes/registry.js';
import type { ResolvedWorkbench, WorkbenchWorkspaceBinding } from '../types.js';
import { ExecutionPackage } from '../workbench/executionpackage.js';
import type { PreflightResult } from '../workbench/preflight.js';
import { isRemoteRuntime, selectedRuntime } from '../workbench/runtimes.js';
import type { RunEvents } from './events.js';
import { publishRunOutcome } from './outcomes.js';
import { RunStore } from './store.js';

interface ExecutionPreparationOptions {
    workbench: ResolvedWorkbench;
    workspaceDirectory: string;
    events: RunEvents;
    mode: 'one-shot' | 'session';
    home?: string;
    reference?: string;
    workspaces?: WorkbenchWorkspaceBinding[];
    session?: RunnerSessionContext;
    allowHostDocker?: boolean;
    allowUncheckedGpu?: boolean;
    captureOutcomes?: boolean;
    connection?: string;
    allowAuthentication?: boolean;
    repository?: RepositoryBinding;
    /** Host-owned execution assets, such as an eval's flattened Git baseline. */
    assets?: RuntimeAsset[];
}

interface ExecutionPreparationDependencies {
    environment: Record<string, string | undefined>;
    runners?: Pick<RunnerRegistry, 'resolve'>;
    runtimes: Pick<RuntimeRegistry, 'resolve'>;
    now?: () => Date;
    /** The run records of the Workbench home, for runs that link outcomes and retain edits. */
    runs?: Pick<RunStore, 'read' | 'update' | 'list'>;
    checkouts?: Pick<RepositoryCheckoutStore, 'find' | 'record' | 'forget'>;
    repositories?: (
        home: string,
        binding: RepositoryBinding,
        environment: Record<string, string | undefined>
    ) => RepositoryWorkspace;
}

interface PreparedExecution {
    runner: PreparedRunner;
    runtime: PreparedRuntime;
    preflight: PreflightResult;
    configuration: ResolvedRunnerConfiguration;
    authentication?: RunnerConnectionSelection;
}

/** Reports a preview announcement the engine ignored. */
const warn = (message: string) => {
    process.stderr.write(`wb: ${message}\n`);
};

/** Owns preparation resources, including partially prepared resources on failure. */
export class ExecutionPreparation {
    private readonly executionPackage = new ExecutionPackage();
    private executionWorkbench: ResolvedWorkbench | undefined;
    private runner: PreparedRunner | undefined;
    private runtime: PreparedRuntime | undefined;
    private outcomes: OutcomeLifecycle | undefined;
    private preparation: Promise<PreparedExecution> | undefined;
    private release: Promise<void> | undefined;
    private repository: RepositoryWorkspace | undefined;
    private collection: Promise<RunOutcome | undefined> | undefined;
    private previews: PreviewChannel | undefined;

    constructor(
        private readonly options: ExecutionPreparationOptions,
        private readonly dependencies: ExecutionPreparationDependencies
    ) {}

    prepare(): Promise<PreparedExecution> {
        if (this.release)
            return Promise.reject(new Error('Execution preparation is closed'));
        this.preparation ??= this.prepareOnce();
        return this.preparation;
    }

    collect(completeness: OutcomeCompleteness): Promise<RunOutcome | undefined> {
        this.collection ??= this.collectOnce(completeness).catch((error) => {
            this.collection = undefined;
            throw error;
        });
        return this.collection;
    }

    private async collectOnce(
        completeness: OutcomeCompleteness
    ): Promise<RunOutcome | undefined> {
        // Collection ends the run's last turn, so later announcements are not published.
        await this.previews?.close();
        await this.runtime?.previews?.close();
        const outcome = await this.outcomes?.collect(this.runtime, completeness);
        const { home, repository, events } = this.options;
        if (!outcome || !home || !repository || !this.repository) return outcome;
        const store = new OutcomeStore(home);
        try {
            if ((await store.receipt(outcome.id)).state === 'pending') {
                await new OutcomeApplier(store).apply(outcome, {
                    primary: this.repository.directory,
                });
                await publishRunOutcome(
                    this.dependencies.runs,
                    events,
                    outcome,
                    'applied'
                );
            }
            return outcome;
        } finally {
            await store.close();
        }
    }

    async checkpoint(turn: number): Promise<RunOutcome | undefined> {
        await this.previews?.refresh();
        await this.runtime?.previews?.refresh();
        return this.outcomes?.checkpoint(this.runtime, turn);
    }

    infrastructure(): Promise<RuntimeInfrastructureMetadata | undefined> {
        return (
            this.runtime?.infrastructure?.().catch(() => undefined) ??
            Promise.resolve(undefined)
        );
    }

    cleanup(): Promise<void> {
        this.release ??= this.cleanupOnce();
        return this.release;
    }

    private async prepareOnce(): Promise<PreparedExecution> {
        const { home, session } = this.options;
        const workbench = await this.executionPackage.stage(this.options.workbench);
        this.executionWorkbench = workbench;
        const runtimeName = selectedRuntime(workbench).name;
        let workspaceDirectory = this.options.workspaceDirectory;
        let environment = this.dependencies.environment;
        if (this.options.repository) {
            if (this.options.captureOutcomes === false)
                throw new Error(
                    'Repository execution requires durable outcome capture'
                );
            const { runs, checkouts } = this.dependencies;
            if (!home || !runs || !checkouts)
                throw new Error(
                    'Repository execution requires a persistent Workbench home'
                );
            if (this.options.workspaces?.length || this.options.allowHostDocker)
                throw new Error(
                    'Repository execution cannot bind host workspaces or Docker'
                );
            this.repository = (
                this.dependencies.repositories ??
                ((home, binding, environment) =>
                    new RepositoryWorkspace(home, checkouts, binding, environment))
            )(home, this.options.repository, environment);
            this.repository.assertCredentialsOwnedByEngine(workbench);
            await this.options.events.emit('repository.preparing', {
                repository: `${this.options.repository.owner}/${this.options.repository.name}`,
                revision: this.options.repository.revision,
            });
            const identity = await this.repository.prepare(runtimeName);
            await new RepositoryRetention(home, runs, this.options.repository).restore(
                this.options.events.runId,
                this.repository.directory
            );
            workspaceDirectory = this.repository.directory;
            const credentials = new RepositoryCredentials(environment);
            const token =
                this.options.repository.delivery === 'pr'
                    ? await credentials.token(true)
                    : undefined;
            environment = {
                ...new RepositoryCredentials(environment).runnerEnvironment(),
                WORKBENCH_REPOSITORY: `${this.options.repository.owner}/${this.options.repository.name}`,
                WORKBENCH_REPOSITORY_REVISION: this.options.repository.revision,
                ...(token
                    ? {
                          GH_TOKEN: token,
                          GIT_TERMINAL_PROMPT: '0',
                          GIT_CONFIG_COUNT: '4',
                          GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
                          GIT_CONFIG_VALUE_0: '',
                          GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
                          GIT_CONFIG_VALUE_1: '!gh auth git-credential',
                          GIT_CONFIG_KEY_2: 'user.name',
                          GIT_CONFIG_VALUE_2: identity?.name,
                          GIT_CONFIG_KEY_3: 'user.email',
                          GIT_CONFIG_VALUE_3: identity?.email,
                      }
                    : {}),
            };
            await this.options.events.emit('repository.ready', {
                repository: environment.WORKBENCH_REPOSITORY,
                revision: this.options.repository.revision,
            });
        }
        if (home && this.options.captureOutcomes !== false) {
            this.outcomes = await OutcomeLifecycle.create({
                home,
                runId: this.options.events.runId,
                ...(this.dependencies.runs ? { runs: this.dependencies.runs } : {}),
                ...(session?.nativeSessionId ? { resumeSessionId: session.id } : {}),
                ...(this.dependencies.now ? { now: this.dependencies.now } : {}),
                onAvailable: (outcome, state) =>
                    publishRunOutcome(
                        this.dependencies.runs,
                        this.options.events,
                        outcome,
                        state
                    ),
            });
        }
        const provider = this.dependencies.runtimes.resolve(runtimeName);
        // A host run announces through a control file the engine reads here; a
        // sandbox runtime carries its own announcements as `runtime.previews`.
        if (home && this.outcomes && provider.placement === 'host') {
            this.previews = new PreviewChannel({
                home,
                runId: this.options.events.runId,
                events: this.options.events,
                reserved: () => this.runtime?.reservedPorts?.() ?? [],
                warn,
            });
            await this.previews.install();
            environment = this.previews.environment(environment);
        }
        const runners = this.dependencies.runners ?? RunnerRegistry.standard();
        const harness = runners.resolve(workbench.manifest.runner);
        const contract = harness.runtimeContract();
        this.runner = await harness.prepare(workbench, environment);
        this.runtime = await provider.prepare({
            workbench,
            workspaceDirectory,
            environment,
            runner: contract,
            assets: [
                { path: workspaceDirectory, access: 'read-write' },
                ...(this.repository
                    ? [
                          {
                              path:
                                  runtimeName === 'local'
                                      ? join(workspaceDirectory, '.git')
                                      : this.repository.agentGitDirectory,
                              access: 'read-write' as const,
                              git: true,
                          },
                      ]
                    : []),
                { path: workbench.packageDirectory, access: 'read-only' },
                ...(this.options.workspaces ?? []).map((workspace) => ({
                    path: workspace.path,
                    access: workspace.access,
                    workspace: workspace.name,
                })),
                ...this.runner.assets,
                ...(this.options.assets ?? []),
                ...(session
                    ? [
                          {
                              path: session.directory,
                              access: 'read-write' as const,
                              state: true,
                          },
                      ]
                    : []),
            ],
            authorizations: { hostDocker: this.options.allowHostDocker ?? false },
            allowUncheckedGpu: this.options.allowUncheckedGpu ?? false,
            purpose: 'run',
            ...(this.options.repository
                ? {
                      repository: {
                          name: `${this.options.repository.owner}/${this.options.repository.name}`,
                          revision: this.options.repository.revision,
                          delivery: this.options.repository.delivery,
                      },
                  }
                : {}),
            // Only a runner with a credential file has a store to sync.
            ...(isRemoteRuntime(runtimeName) && home && contract.credentialEnvironment
                ? {
                      credentials: await new RunnerCredentialStore(home).prepare(
                          runtimeName,
                          workbench.manifest.runner
                      ),
                  }
                : {}),
            ...(home
                ? {
                      run: {
                          id: this.options.events.runId,
                          scope: RunStore.scope(home),
                      },
                  }
                : {}),
            ...(this.outcomes
                ? {
                      outcome: {
                          directory: this.outcomes.output.directory,
                          ...(home ? { home } : {}),
                      },
                  }
                : {}),
        });
        const preflight = await this.runtime.preflight();
        this.previews?.watch();
        // A sandbox runtime carries its own announcements. A signed URL is a
        // credential, so its previews are published without one.
        this.runtime.previews?.watch({
            available: async (preview) => {
                await this.options.events.emit('preview.available', {
                    name: preview.name,
                    port: preview.port,
                    protocol: 'http',
                });
            },
            warn,
        });
        const selection = await this.selectConnection(
            runners,
            this.runner,
            this.runtime
        );
        return { runner: this.runner, runtime: this.runtime, preflight, ...selection };
    }

    private async selectConnection(
        runners: Pick<RunnerRegistry, 'resolve'>,
        runner: PreparedRunner,
        runtime: PreparedRuntime
    ): Promise<Pick<PreparedExecution, 'configuration' | 'authentication'>> {
        const { home, connection } = this.options;
        const workbench = this.executionWorkbench ?? this.options.workbench;
        const store = home ? new ConnectionStore(home) : undefined;
        const inspector = new ConnectionInspector({
            workbench,
            runtime,
            runner,
            reference: this.options.reference ?? workbench.manifest.name,
            ...(store ? { store } : {}),
            runners,
        });
        if (connection) inspector.assertAllowed(connection);
        if (this.options.mode === 'one-shot') {
            return { configuration: await inspector.require(connection) };
        }
        const preferred = await store?.find(ConnectionStore.context(workbench));
        let status: Awaited<ReturnType<ConnectionInspector['inspect']>> | undefined;
        let failure: unknown;
        try {
            status = await inspector.inspect({
                ...(preferred ? { preferredConnection: preferred } : {}),
                // The requested connection decides what is inspected, as in a
                // one-shot run, so a login another runner keeps is checked too.
                ...(connection ? { discoverConnections: true, connection } : {}),
            });
        } catch (error) {
            if (!preferred || !matchesRequestedConnection(preferred, connection))
                throw error;
            failure = error;
        }
        const authenticated = connection
            ? status?.connections.find((candidate) =>
                  matchesRequestedConnection(candidate, connection)
              )
            : undefined;
        if (authenticated)
            return { configuration: inspector.configurationFor(authenticated) };
        if (!connection && status?.configuration)
            return { configuration: status.configuration };
        if (preferred && matchesRequestedConnection(preferred, connection)) {
            const harness = runners.resolve(workbench.manifest.runner);
            // Another runner's own login serves it, which no run can sign in to.
            if (
                delegatedMethod(
                    harness.connection,
                    runtime.name,
                    preferred.provider,
                    preferred.nativeProvider,
                    new ModelRouter(ActiveModelCatalog.current())
                )
            ) {
                throw (
                    failure ??
                    new AuthenticationRequiredError(
                        `${preferred.nativeProvider} is not signed in for ${workbench.manifest.name} in the ${runtime.name} runtime`
                    )
                );
            }
            if (!this.options.allowAuthentication) {
                throw new AuthenticationRequiredError(
                    `Authentication is required for ${preferred.provider}. Start a foreground task run once to finish ${preferred.nativeProvider} sign-in.`
                );
            }
            if (!harness.connection.inRunSignIn) {
                throw new Error(
                    `First-run authentication for ${workbench.manifest.runner} is not available inside a Workbench run yet`
                );
            }
            return {
                configuration: inspector.configurationFor(preferred),
                authentication: preferred,
            };
        }
        const model = status?.model ?? workbench.manifest.model.id;
        const connect =
            status?.connectCommand ??
            connectCommand(
                this.options.reference ?? workbench.manifest.name,
                runtime.name
            );
        if (connection) {
            throw new AuthenticationRequiredError(
                `Connection ${connection} is not authenticated for ${model} with ${workbench.manifest.runner} in the ${runtime.name} runtime. ${connectAdvice(connect)}.`
            );
        }
        throw new AuthenticationRequiredError(
            `No authenticated route is available for ${model}. ${connectAdvice(connect)}.`
        );
    }

    private async cleanupOnce(): Promise<void> {
        await this.preparation?.catch(() => undefined);
        const results = await Promise.allSettled([
            Promise.resolve().then(async () => {
                await this.runtime?.cleanup();
            }),
            Promise.resolve().then(() => this.runner?.cleanup()),
            Promise.resolve().then(() => this.outcomes?.cleanup()),
            Promise.resolve().then(() => this.previews?.remove()),
        ]);
        const failure = results.find(
            (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        await this.executionPackage.cleanup();
        if (failure) throw failure.reason;
    }
}

function matchesRequestedConnection(
    selection: RunnerConnectionSelection,
    requested: string | undefined
): boolean {
    if (!requested) return true;
    const normalized = requested.trim().toLowerCase();
    return (
        selection.provider.toLowerCase() === normalized ||
        selection.nativeProvider.toLowerCase() === normalized
    );
}
