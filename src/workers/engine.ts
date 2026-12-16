import type { SavedWorkbenchCatalog } from '../catalog/saved.js';
import type { CatalogWriter } from '../catalog/writer.js';
import type { RunnerRegistry } from '../runners/registry.js';
import type { DetachedRunLauncher } from '../runs/detached.js';
import type { WorkbenchEvent } from '../runs/events.js';
import { RunStore } from '../runs/store.js';
import type { DockerRunContainers } from '../runtimes/docker/liveness.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import type { SessionControl } from '../sessions/control.js';
import type { SessionStore } from '../sessions/store.js';
import type { RemoteWorkbenchPackage } from '../sources/index.js';
import type { WorkbenchManifest } from '../types.js';
import { type HostDescriber, NodeHost } from '../workbench/host.js';
import {
    WorkbenchEnvironment,
    WorkbenchResolver,
    withRuntime,
} from '../workbench/index.js';
import { ReservedEnvironment } from '../workbench/reserved.js';
import { requirementsOf } from '../workbench/runtimes.js';
import { WorkerCheckout } from './checkout.js';
import {
    type WorkerAdmission,
    type WorkerLaunch,
    type WorkerOutcome,
    WorkerRejection,
    type WorkerRunContext,
    type WorkerRunHost,
} from './contracts.js';
import { runSpec, type WorkerRunEnvironment } from './environment.js';
import { WorkerSessionExpiry } from './expiry.js';
import type { WorkerHome } from './home.js';
import type { WorkerLog } from './log.js';
import { WorkerOutcomeLayout } from './outcome.js';
import { WorkerPartFiles } from './partfiles.js';
import { WorkerParts } from './parts.js';
import type { RunStart, WorkerCommand } from './protocol.js';
import { WorkerRunResources } from './resources.js';
import { WorkerSessionRuns } from './runs.js';
import { WorkerRunnerVersions } from './versions.js';

export interface WorkerEngineOptions {
    home: WorkerHome;
    services: {
        runs: Pick<
            RunStore,
            | 'read'
            | 'readEventsAfter'
            | 'lastEvent'
            | 'reconcile'
            | 'update'
            | 'appendEvent'
        >;
        sessions: Pick<SessionStore, 'read'>;
        catalog: Pick<SavedWorkbenchCatalog, 'find'>;
        writer: Pick<CatalogWriter, 'addRemote' | 'remove'>;
        launcher: Pick<DetachedRunLauncher, 'start'>;
        control: Pick<SessionControl, 'send' | 'answer' | 'cancel'>;
    };
    runners: Pick<RunnerRegistry, 'find'>;
    environment: WorkerRunEnvironment;
    /** The worker's slug. */
    worker: string;
    /** The URL of the API the worker belongs to, the one place besides GitHub a repository is fetched from. */
    api: string;
    log?: Pick<WorkerLog, 'write'>;
    /** The machine the worker runs on. Defaults to this one. */
    host?: HostDescriber;
    /** Downloads the package archive behind a run's signed URL. */
    download: (url: string, versionId: string) => Promise<RemoteWorkbenchPackage>;
    /** Checks a local run's runner CLI is new enough. Defaults to asking this machine's. */
    versions?: Pick<WorkerRunnerVersions, 'check'>;
    now?: () => Date;
    containers?: Pick<DockerRunContainers, 'exists' | 'remove'>;
    parts?: WorkerParts;
}

/**
 * Runs worker assignments as ordinary detached sessions in the worker's own
 * engine home. A session's runs are read as one stream, numbered
 * consecutively, so a continuation after `send` extends the run's sequence.
 */
export class WorkerEngine implements WorkerRunHost {
    readonly #options: WorkerEngineOptions;
    readonly #outcomes: WorkerOutcomeLayout;
    readonly #sessions: WorkerSessionRuns;
    readonly #versions: Pick<WorkerRunnerVersions, 'check'>;
    readonly #resources: WorkerRunResources;
    readonly #parts: WorkerParts;

    constructor(options: WorkerEngineOptions) {
        this.#options = options;
        this.#parts =
            options.parts ??
            new WorkerParts(options.home.root, options.api, options.containers);
        this.#outcomes = new WorkerOutcomeLayout(options.home.root);
        this.#sessions = new WorkerSessionRuns(options.services);
        this.#versions = options.versions ?? new WorkerRunnerVersions();
        this.#resources = new WorkerRunResources(
            options.services.runs,
            options.containers
        );
    }

    async admit(start: RunStart): Promise<WorkerAdmission> {
        if (start.eval) WorkerPartFiles.check(this.#options.api, start.eval);
        const alias = packageAlias(start.session_id);
        const existed = Boolean(await this.#options.services.catalog.find(alias));
        try {
            const workbench = await this.#options.download(
                start.workbench.download_url,
                start.workbench.version_id
            );
            await this.#options.services.writer.addRemote({ alias, workbench });
        } catch (error) {
            throw new WorkerRejection(
                `The Workbench package could not be prepared: ${message(error)}`
            );
        }
        const resolved = await new WorkbenchResolver().resolve(alias, {
            home: this.#options.home.root,
            savedOnly: true,
        });
        try {
            const workbench = withRuntime(resolved.workbench, start.runtime);
            // A GPU requirement passes on this machine's own GPU discovery,
            // never on an acknowledgement.
            await RuntimeRegistry.standard(
                this.#options.host ? { host: this.#options.host } : {}
            ).requirements.verify(workbench);
            // A declared name pulls its value from the run's environment, so
            // a package must not reach the worker's own settings through one.
            ReservedEnvironment.check(workbench);
            this.#checkCapacity(workbench.manifest);
            // A local run uses this machine's own CLI; a container brings its own.
            const runner = this.#options.runners.find(workbench.manifest.runner);
            if (runner && start.runtime === 'local') await this.#versions.check(runner);
            return {
                workbench: workbench.manifest.name,
                runner: workbench.manifest.runner,
                package: alias,
            };
        } catch (error) {
            // A package saved only for a run that is refused is not kept.
            if (!existed)
                await this.#options.services.writer.remove(alias).catch(() => {});
            throw new WorkerRejection(message(error));
        } finally {
            await resolved.cleanup();
        }
    }

    async launch(start: RunStart, launch: WorkerLaunch): Promise<string> {
        launch.signal.throwIfAborted();
        if (start.eval) return this.#launchPart(start, launch);
        const smoke = this.#resources.begin(
            start.run_id,
            this.#options.home.root,
            start.runtime
        );
        launch.step('preparing the workspace');
        const directory = await this.#options.home.ensure(
            this.#options.home.workspaceDirectory(start.run_id)
        );
        const runner = await this.#runner(packageAlias(start.session_id));
        const environment = await this.#options.environment
            .build(runSpec(start), runner, launch.signal)
            .catch(async (error: unknown) => {
                await this.#options.environment.release(start.run_id);
                throw error;
            });
        // A repository run is a plain directory run on its own checkout,
        // fetched through the run's credential. The engine's own repository
        // mode, which uses a GitHub token, is never used by a worker.
        if (start.workspace) {
            launch.step('checking out the repository');
            await new WorkerCheckout(this.#options.api, this.#options.log).clone(
                start.workspace,
                directory,
                environment,
                launch.signal
            );
        }
        launch.signal.throwIfAborted();
        // The worker's own process reads these values too, so a reserved
        // name, such as one that preloads code, never comes from the server.
        const keys = Object.fromEntries(
            Object.entries(start.env).filter(
                ([name]) => !ReservedEnvironment.isReserved(name)
            )
        );
        launch.signal.throwIfAborted();
        const run = await this.#start(
            start,
            directory,
            environment,
            keys,
            launch,
            smoke
        );
        return run.session_id ?? run.id;
    }

    events(session: string, after: number): Promise<WorkbenchEvent[]> {
        if (this.#parts.owns(session)) return this.#parts.events(session, after);
        return this.#sessions.events(session, after);
    }

    async active(session: string): Promise<boolean> {
        if (this.#parts.owns(session)) return this.#parts.active(session);
        const latest = await this.#sessions.latest(session);
        if (!latest) return false;
        const run = await this.#options.services.runs.reconcile(latest);
        return !RunStore.isTerminal(run.status);
    }

    async containerExists(session: string): Promise<boolean | undefined> {
        if (this.#parts.owns(session)) return this.#parts.containerExists(session);
        const latest = await this.#sessions.latest(session);
        return latest ? this.#resources.containers.exists(latest.id) : undefined;
    }

    async fail(session: string, reason: string): Promise<void> {
        if (this.#parts.owns(session)) return this.#parts.fail(session, reason);
        const latest = await this.#sessions.latest(session);
        if (latest) await this.#resources.stop(latest.id, 'failed', reason);
    }

    async command(
        session: string,
        command: WorkerCommand,
        context: WorkerRunContext
    ): Promise<void> {
        if (this.#parts.owns(session)) {
            if (command.kind === 'cancel') return this.#parts.cancel(session);
            throw new WorkerRejection('This execution accepts cancellation only');
        }
        const control = this.#options.services.control;
        if (command.kind === 'cancel') {
            await control.cancel(session, this.#resources);
            return;
        }
        if (command.kind === 'answer') {
            const id = command.payload.request_id;
            const response = command.payload.response;
            if (typeof id !== 'string' || !id)
                throw new Error('answer requires payload.request_id');
            if (typeof response === 'string') {
                await control.answer(session, id, response);
                return;
            }
            if (
                !Array.isArray(response) ||
                !response.every(
                    (entry) =>
                        Array.isArray(entry) &&
                        entry.every((choice) => typeof choice === 'string')
                )
            )
                throw new Error(
                    'answer requires payload.response as text or arrays of strings'
                );
            await control.answer(session, id, JSON.stringify(response));
            return;
        }
        const text = command.payload.text;
        if (typeof text !== 'string' || !text.trim())
            throw new Error(`${command.kind} requires payload.text`);
        const latest = await this.#sessions.latest(session).catch(() => undefined);
        if (!latest)
            throw new WorkerRejection(
                'This worker session is no longer available and cannot be continued'
            );
        if (RunStore.isTerminal(latest.status)) {
            const runs = await Promise.all(
                (await this.#sessions.ids(session)).map((id) =>
                    this.#options.services.runs.read(id)
                )
            );
            if (
                WorkerSessionExpiry.expired(
                    runs,
                    (this.#options.now ?? (() => new Date()))()
                )
            )
                throw new WorkerRejection(
                    'This worker session expired seven days after its last run ended and cannot be continued'
                );
        }
        const environment = await this.#continuation(context);
        await control.send(
            session,
            text,
            command.kind,
            environment,
            RunStore.isTerminal(latest.status)
                ? (context.run.auth ?? undefined)
                : undefined
        );
    }

    async outcomes(session: string, uploaded: string[]): Promise<WorkerOutcome[]> {
        if (this.#parts.owns(session)) return [];
        const outcomes: WorkerOutcome[] = [];
        for (const id of await this.#sessions.ids(session)) {
            if (uploaded.includes(id)) continue;
            const run = await this.#options.services.runs.read(id);
            if (!RunStore.isTerminal(run.status) || !run.outcome_id) continue;
            const outcome = await this.#outcomes.read(run.outcome_id);
            const pullRequest = WorkerOutcomeLayout.pullRequest(outcome);
            outcomes.push({
                run: run.id,
                ...(pullRequest !== undefined ? { pullRequest } : {}),
                files: () => this.#outcomes.files(outcome),
            });
        }
        return outcomes;
    }

    async discardOutcomes(session: string): Promise<boolean> {
        if (this.#parts.owns(session)) return false;
        const runs = [];
        for (const id of await this.#sessions.ids(session)) {
            const run = await this.#options.services.runs.read(id);
            if (RunStore.isTerminal(run.status)) runs.push(run);
        }
        return this.#outcomes.discard(runs);
    }

    async release(runId: string): Promise<void> {
        try {
            await this.#parts.release(runId);
            await this.#resources.release(runId);
        } finally {
            await this.#options.environment.release(runId);
        }
    }

    async recover(
        active: Array<{ run_id: string; runtime: string; session_id: string | null }>
    ): Promise<void> {
        for (const run of active)
            if (run.session_id && this.#parts.owns(run.session_id))
                await this.#parts.active(run.session_id);
        await this.#options.environment.releaseExcept(
            new Set(active.map((run) => run.run_id))
        );
    }

    async #launchPart(start: RunStart, launch: WorkerLaunch): Promise<string> {
        const runner = await this.#runner(packageAlias(start.session_id));
        const environment = await this.#options.environment.build(
            runSpec(start),
            runner,
            launch.signal
        );
        const keys = Object.fromEntries(
            Object.entries(start.env).filter(
                ([name]) => !ReservedEnvironment.isReserved(name)
            )
        );
        const resolved = await new WorkbenchResolver().resolve(
            packageAlias(start.session_id),
            {
                home: this.#options.home.root,
                savedOnly: true,
            }
        );
        try {
            const workbench = withRuntime(resolved.workbench, start.runtime);
            Object.assign(
                environment,
                new WorkbenchEnvironment().bind(
                    workbench,
                    { file: keys, explicit: new Map() },
                    environment
                )
            );
            return await this.#parts.launch(
                start,
                packageAlias(start.session_id),
                environment,
                launch
            );
        } finally {
            await resolved.cleanup();
        }
    }

    #start(
        start: RunStart,
        directory: string,
        environment: Record<string, string | undefined>,
        keys: Record<string, string>,
        launch: WorkerLaunch,
        smokeRun: { id: string; scope: string }
    ) {
        return this.#options.services.launcher.start({
            signal: launch.signal,
            step: launch.step,
            smokeRun,
            prepared: (run) => this.#resources.prepared(start.run_id, run.id),
            workbench: packageAlias(start.session_id),
            task: start.task,
            directory,
            runtime: start.runtime,
            rawArgs: [],
            environmentOverrides: { file: keys, explicit: new Map() },
            allowHostDocker: false,
            allowUncheckedGpu: false,
            ...(start.auth ? { auth: start.auth } : {}),
            environment,
        });
    }

    /**
     * A container run is limited, not refused, by the runtime's own check, so the
     * worker also refuses one that needs more CPUs or memory than the machine has.
     */
    #checkCapacity(manifest: WorkbenchManifest): void {
        const requirements = requirementsOf(manifest);
        const host = (this.#options.host ?? new NodeHost()).describe();
        if (requirements.cpu !== undefined && requirements.cpu > host.cpus)
            throw new Error(
                `Workbench ${manifest.name} needs ${requirements.cpu} CPUs; this worker has ${host.cpus}`
            );
        const memory = Math.floor(host.memoryBytes / 1024 ** 3);
        if (requirements.memory_gb !== undefined && requirements.memory_gb > memory)
            throw new Error(
                `Workbench ${manifest.name} needs ${requirements.memory_gb} GB of memory; this worker has ${memory} GB`
            );
    }

    /** The runner a saved package names. */
    async #runner(alias: string): Promise<string> {
        const resolved = await new WorkbenchResolver().resolve(alias, {
            home: this.#options.home.root,
            savedOnly: true,
        });
        try {
            return resolved.workbench.manifest.runner;
        } finally {
            await resolved.cleanup();
        }
    }

    /**
     * The environment a continuation runs with: the original run's, bound
     * again while this process holds its start, or rebuilt from the saved
     * starting member after a restart, without the start's credentials.
     */
    async #continuation(
        context: WorkerRunContext
    ): Promise<Record<string, string | undefined>> {
        const start = context.start;
        if (!start)
            return this.#options.environment.build(
                { ...context.run, image_pull: null, repository: {} },
                context.run.runner
            );
        const resolved = await new WorkbenchResolver().resolve(
            packageAlias(start.session_id),
            { home: this.#options.home.root, savedOnly: true }
        );
        try {
            const workbench = withRuntime(resolved.workbench, start.runtime);
            const inherited = await this.#options.environment.build(
                runSpec(start),
                workbench.manifest.runner
            );
            return new WorkbenchEnvironment().bind(
                workbench,
                { file: { ...start.env }, explicit: new Map() },
                inherited
            );
        } finally {
            await resolved.cleanup();
        }
    }
}

/**
 * The saved alias of a session's package in the worker home. It is per
 * session, not per version: a repository run's package carries a note about
 * its repository, so one version arrives with different bytes for different
 * runs, and a continuation must find exactly the package its session began.
 */
export function packageAlias(sessionId: string): string {
    const slug = sessionId
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (!slug) throw new WorkerRejection('The run names an invalid session');
    return `session-${slug}`;
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
