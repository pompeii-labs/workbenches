import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import type { SnapshotGuard } from '../catalog/guard.js';
import { WorkbenchPackage } from '../catalog/index.js';
import type { CatalogSnapshots } from '../catalog/snapshots.js';
import type { CatalogWriter } from '../catalog/writer.js';
import { AuthenticationRequiredError } from '../connections/error.js';
import type { RepositoryCheckoutStore } from '../database/checkouts.js';
import type { Connection } from '../database/connection.js';
import type { LegacyLayout } from '../legacy/layout.js';
import { modelLabel } from '../models/index.js';
import type { RegistryClient } from '../registry/client.js';
import { RepositoryGitHub, RepositoryWorkspace } from '../repositories/index.js';
import { RunnerRegistry } from '../runners/index.js';
import {
    SessionIdentity,
    type SessionStore,
    type StoredSession,
} from '../sessions/index.js';
import type { WorkbenchWorkspaceBinding } from '../types.js';
import {
    isRemoteRuntime,
    type ResolvedWorkbenchReference,
    selectedRuntime,
    withRuntime,
} from '../workbench/index.js';
import { Workbench } from '../workbench/workbench.js';
import { type RunHandle, StoredRunHandle } from './handle.js';
import { RunStore, type StoredRun } from './store.js';
import { RunTermination } from './termination.js';

export interface PrepareRunOptions {
    resolved: ResolvedWorkbenchReference;
    task?: string;
    mode: 'foreground' | 'detached' | 'interactive';
    workspaces?: WorkbenchWorkspaceBinding[];
    allowHostDocker?: boolean;
    /** Accept a local GPU requirement GPU discovery could not confirm. A resumed session inherits it. */
    allowUncheckedGpu?: boolean;
    reference?: string;
    session?: StoredSession;
    connection?: string;
    /** The host environment repository access is resolved from. Defaults to this process's. */
    environment?: Record<string, string | undefined>;
}

export interface DispatchRunOptions {
    signal?: AbortSignal;
    id: string;
    cwd: string;
    /** The whole environment of the detached process. Defaults to this process's. */
    environment?: Record<string, string | undefined>;
    waitForInitialTurn?: boolean;
}

export class RunDispatcher {
    private readonly identity = new SessionIdentity();

    constructor(
        private readonly home: string,
        private readonly connection: Connection,
        private readonly store: RunStore,
        private readonly sessions: SessionStore,
        private readonly legacy: Pick<LegacyLayout, 'assertNoLiveWorker'>,
        private readonly snapshots: Pick<
            CatalogSnapshots,
            'packagePath' | 'materialize'
        >,
        private readonly guard: Pick<SnapshotGuard, 'exclusive'>,
        private readonly catalog: Pick<CatalogWriter, 'releaseSnapshot'>,
        private readonly checkouts: Pick<
            RepositoryCheckoutStore,
            'find' | 'record' | 'forget'
        >,
        private readonly registry: Pick<RegistryClient, 'apiUrl'>
    ) {}

    async prepare(options: PrepareRunOptions): Promise<StoredRun> {
        await this.legacy.assertNoLiveWorker();
        const workbench = withRuntime(
            !options.session && options.resolved.source === 'local'
                ? await Workbench.load(
                      options.resolved.workbench.packageDirectory,
                      RunnerRegistry.standard()
                  )
                : options.resolved.workbench,
            options.resolved.workbench.selectedRuntime
        );
        const runtime = selectedRuntime(workbench).name;
        const workspaceDirectory =
            runtime === 'local'
                ? await realpath(options.resolved.workspaceDirectory)
                : options.resolved.workspaceDirectory;
        const allowUncheckedGpu =
            options.allowUncheckedGpu ?? options.session?.allow_unchecked_gpu ?? false;
        const id = RunStore.createId();
        const execution = this.executionFor(workbench.manifest.runner);
        const reference =
            options.session?.reference ?? options.reference ?? workbench.manifest.name;
        const workspaces = options.session?.workspaces ?? options.workspaces ?? [];
        const files = await new WorkbenchPackage(workbench).files();
        const digest = WorkbenchPackage.digest(files);
        const suggestedName = options.task
            ? this.identity.fromPrompt(options.task)
            : undefined;
        if (options.session) this.assertCompatible(options, options.session, digest);
        const repository =
            options.session?.repository ??
            (options.resolved.repository
                ? await (
                      await RepositoryGitHub.forEnvironment(
                          options.environment ?? process.env,
                          true
                      )
                  ).resolve(options.resolved.repository, id)
                : undefined);
        if (repository) {
            if (workspaces.length || options.allowHostDocker)
                throw new Error(
                    'Repository runs cannot bind host workspaces or the host Docker engine'
                );
            new RepositoryWorkspace(
                this.home,
                this.checkouts,
                repository,
                options.environment ?? process.env
            ).assertCredentialsOwnedByEngine(workbench);
        }
        // Capture package bytes only. Workspace ownership and identity are unchanged.
        // Snapshots are content addressed and shared, so identical packages are stored once.
        const packagePath =
            options.session?.workbench_path ??
            this.snapshots.packagePath(digest, basename(workbench.packageDirectory));
        const createSession = () =>
            this.sessions.create({
                id,
                ...(suggestedName ? { name: suggestedName } : {}),
                workbench: workbench.manifest.name,
                workbench_version: workbench.manifest.version,
                runner: workbench.manifest.runner,
                model: modelLabel(workbench.manifest.model),
                runtime,
                ...(allowUncheckedGpu ? { allow_unchecked_gpu: true } : {}),
                reference,
                workbench_path: packagePath,
                ...(options.resolved.source === 'local'
                    ? { source_workbench_path: workbench.packageDirectory }
                    : {}),
                workbench_digest: digest,
                workspace: workspaceDirectory,
                ...(repository ? { repository } : {}),
                workspaces,
                ...(options.resolved.registry
                    ? { registry: options.resolved.registry }
                    : {}),
                latest_run_id: id,
            });
        let session: StoredSession;
        if (options.session) {
            session = options.session;
        } else {
            let acquired = false;
            try {
                // The snapshot must exist from the moment a session refers to it, and
                // must not be released in between.
                session = await this.guard.exclusive(digest, async () => {
                    acquired = true;
                    await this.snapshots.materialize(
                        basename(workbench.packageDirectory),
                        files,
                        digest
                    );
                    return createSession();
                });
            } catch (error) {
                // Never wait on the lease again when acquiring it is what failed.
                if (acquired)
                    await this.catalog.releaseSnapshot(digest).catch(() => {});
                throw error;
            }
        }
        let stored: StoredRun;
        try {
            stored = await this.store.create({
                id,
                metadata: {
                    workbench: workbench.manifest.name,
                    workbench_version: workbench.manifest.version,
                    runner: workbench.manifest.runner,
                    model: modelLabel(workbench.manifest.model),
                    runtime,
                    workspace: workspaceDirectory,
                    ...(repository ? { repository } : {}),
                    mode: options.mode,
                    execution,
                    workspaces,
                    allow_host_docker: options.allowHostDocker ?? false,
                    session_id: session.id,
                    task: options.task ?? '',
                    ...(options.session ? { resumed_from: session.latest_run_id } : {}),
                    ...(options.resolved.registry
                        ? {
                              registry: options.resolved.registry,
                              registry_event_id: crypto.randomUUID(),
                          }
                        : {}),
                },
                request: {
                    workbench_path: packagePath,
                    workspace: workspaceDirectory,
                    ...(repository ? { repository } : {}),
                    task: options.task ?? '',
                    workspaces,
                    allow_host_docker: options.allowHostDocker ?? false,
                    ...(allowUncheckedGpu ? { allow_unchecked_gpu: true } : {}),
                    runtime,
                    reference,
                    session_id: session.id,
                    ...(session.native_session_id
                        ? { native_session_id: session.native_session_id }
                        : {}),
                    ...(options.connection ? { connection: options.connection } : {}),
                },
            });
        } catch (error) {
            if (!options.session) {
                await this.sessions.remove(session.id);
                await this.catalog.releaseSnapshot(digest);
            }
            throw error;
        }
        if (options.session) {
            await this.sessions.update(session.id, { latest_run_id: stored.id });
        }
        return stored;
    }

    private executionFor(runner: string): 'one_shot' | 'session' {
        const resume =
            RunnerRegistry.standard().session(runner).declaration.capabilities
                .session_resume;
        return resume.status === 'unsupported' ? 'one_shot' : 'session';
    }

    private assertCompatible(
        options: PrepareRunOptions,
        session: StoredSession,
        digest: string
    ): void {
        const workbench = options.resolved.workbench;
        const compatible =
            session.workbench === workbench.manifest.name &&
            session.workbench_version === workbench.manifest.version &&
            session.runner === workbench.manifest.runner &&
            session.model === modelLabel(workbench.manifest.model) &&
            session.runtime === selectedRuntime(workbench).name &&
            session.workbench_path === workbench.packageDirectory &&
            (!session.workbench_digest || session.workbench_digest === digest) &&
            session.workspace === options.resolved.workspaceDirectory;
        if (!compatible) {
            throw new Error(
                `Session ${session.id} does not match the resolved Workbench package`
            );
        }
    }

    handle(id: string): RunHandle {
        return new StoredRunHandle(this.store, this.connection, id);
    }

    async dispatch(options: DispatchRunOptions): Promise<number> {
        let pid: number;
        try {
            options.signal?.throwIfAborted();
            const child = Bun.spawn(this.workerCommand(options.id), {
                cwd: options.cwd,
                // A given environment replaces this process's own; it is never merged over it.
                env: {
                    ...(options.environment ?? process.env),
                    WORKBENCH_HOME: this.home,
                },
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'ignore',
                detached: true,
            });
            child.unref();
            pid = child.pid;
            await this.store.update(options.id, { pid });
        } catch (error) {
            await this.store
                .update(options.id, {
                    status: 'failed',
                    exit_code: 1,
                    finished_at: new Date().toISOString(),
                })
                .catch(() => {});
            throw error;
        }
        try {
            await this.waitUntilStarted(
                options.id,
                options.waitForInitialTurn ?? false,
                options.signal
            );
            return pid;
        } catch (error) {
            if (options.signal?.aborted) {
                await new RunTermination(this.store).stop(options.id, 'cancelled');
                throw error;
            }
            await this.store
                .read(options.id)
                .then((run) => this.store.reconcile(run))
                .catch(() => {});
            throw error;
        }
    }

    private async waitUntilStarted(
        id: string,
        waitForInitialTurn: boolean,
        signal?: AbortSignal
    ): Promise<void> {
        const started = Date.now();
        let startupTimeout = 15_000;
        while (Date.now() - started < startupTimeout) {
            signal?.throwIfAborted();
            const run = await this.store.read(id);
            startupTimeout =
                run.repository ||
                run.runtime === 'docker' ||
                isRemoteRuntime(run.runtime)
                    ? 5 * 60_000
                    : 15_000;
            if (RunStore.isTerminal(run.status)) {
                if (run.status === 'completed') return;
                const events = await this.store.readEvents(id);
                const message = events
                    .toReversed()
                    .find((event) => event.type === 'run.failed')?.data;
                const authentication = AuthenticationRequiredError.fromFailure(message);
                if (authentication) throw authentication;
                throw new Error(
                    typeof message === 'object' &&
                        message !== null &&
                        typeof Reflect.get(message, 'message') === 'string'
                        ? String(Reflect.get(message, 'message'))
                        : `Workbench session failed to start: ${id}`
                );
            }
            if (
                run.status === 'running' &&
                (run.mode === 'interactive' ||
                    run.execution !== 'session' ||
                    Boolean(run.runner_session_id))
            ) {
                if (!waitForInitialTurn || run.execution !== 'session') return;
                const events = await this.store.readEvents(id);
                if (events.some((event) => event.type === 'turn.started')) return;
            }
            if (run.status === 'running') {
                const events = await this.store.readEvents(id);
                if (events.some((event) => event.type === 'authentication.requested')) {
                    return;
                }
            }
            this.store.assertWorkerAlive(run);
            await Bun.sleep(25);
        }
        throw new Error(`Workbench session did not start in time: ${id}`);
    }

    /** The detached worker command, which carries the API URL this process uses. */
    workerCommand(id: string): string[] {
        const executable = process.execPath;
        const runningThroughBun = basename(executable).startsWith('bun');
        const api = ['--api-url', this.registry.apiUrl];
        return runningThroughBun
            ? [executable, Bun.main, '__worker', this.home, id, ...api]
            : [executable, '__worker', this.home, id, ...api];
    }
}
