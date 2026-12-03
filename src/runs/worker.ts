import type { CatalogRegistryReference } from '../catalog/index.js';
import type { RepositoryCheckoutStore } from '../database/checkouts.js';
import type { Connection } from '../database/connection.js';
import { RegistryTelemetry } from '../registry/index.js';
import type { SessionStore } from '../sessions/store.js';
import { RunControl, type RunControlRequest } from './control.js';
import { DuplicateEventSequenceError } from './error.js';
import { RunEvents, type WorkbenchEvent } from './events.js';
import { InteractiveRunWorker } from './interactive-worker.js';
import { NativeRequests } from './native-requests.js';
import type { RunStore, StoredRun } from './store.js';
import {
    WorkbenchRun,
    type WorkbenchRunDependencies,
    type WorkbenchRunOptions,
} from './workbench-run.js';

export interface ExecuteStoredRunOptions {
    id: string;
    environment?: Record<string, string | undefined>;
    signal?: AbortSignal;
}

/** Tries to record a run's failure this many times before giving up. */
const FAILURE_APPEND_ATTEMPTS = 5;

interface RunWorkerDependencies {
    executeRun?: (
        options: WorkbenchRunOptions,
        dependencies?: WorkbenchRunDependencies
    ) => Promise<number>;
}

export class RunWorker {
    private readonly telemetry: RegistryTelemetry;
    private readonly executeRun: NonNullable<RunWorkerDependencies['executeRun']>;

    constructor(
        private readonly home: string,
        private readonly connection: Connection,
        private readonly store: RunStore,
        private readonly sessions: SessionStore,
        private readonly checkouts: Pick<
            RepositoryCheckoutStore,
            'find' | 'record' | 'forget'
        >,
        dependencies: RunWorkerDependencies = {}
    ) {
        this.telemetry = new RegistryTelemetry({ home });
        this.executeRun = dependencies.executeRun ?? WorkbenchRun.execute;
    }

    async executeDispatched(id: string): Promise<number> {
        const run = await this.store.read(id);
        if (run.execution === 'session' || run.mode === 'interactive') {
            return this.interactiveWorker(id).execute({});
        }
        return this.executeDetached(id);
    }

    async execute(options: ExecuteStoredRunOptions): Promise<number> {
        const metadata = await this.store.read(options.id);
        if (metadata.execution === 'session' || metadata.mode === 'interactive') {
            return this.interactiveWorker(options.id).execute({
                ...(options.environment ? { environment: options.environment } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
            });
        }
        const request = await this.store
            .takeRequest(options.id)
            .catch(async (error) => {
                await this.appendFailure(metadata, errorMessage(error)).catch(() => {});
                await this.store.update(options.id, {
                    status: 'failed',
                    exit_code: 1,
                    finished_at: new Date().toISOString(),
                });
                return undefined;
            });
        if (!request) return 1;
        const controller = new AbortController();
        const stopExternalSignal = this.forwardAbort(options.signal, controller);
        const controlAbort = new AbortController();
        const state = { terminal: false };
        const requests = new NativeRequests();
        const controls = this.processControls(
            options.id,
            controller,
            controlAbort.signal,
            state,
            requests
        );
        const registry = metadata.registry;
        const registryEventId = metadata.registry_event_id;
        await this.store.update(options.id, {
            status: 'running',
            started_at: new Date().toISOString(),
            pid: process.pid,
        });
        try {
            const code = await this.executeRun(
                {
                    workbenchPath: request.workbench_path,
                    workspaceDirectory: request.workspace,
                    ...(request.repository ? { repository: request.repository } : {}),
                    task: request.task,
                    workspaces: request.workspaces ?? [],
                    allowHostDocker: request.allow_host_docker ?? false,
                    allowUncheckedGpu: request.allow_unchecked_gpu ?? false,
                    ...(request.runtime ? { runtime: request.runtime } : {}),
                    reference: request.reference ?? metadata.workbench,
                    home: this.home,
                    runId: options.id,
                    signal: controller.signal,
                    onAuthentication: async (request) => {
                        requests.authentication = request;
                    },
                    ...(request.auth ? { auth: request.auth } : {}),
                    onEvent: async (event) => {
                        await this.store.appendEvent(options.id, event);
                    },
                    ...(registry && registryEventId
                        ? {
                              onLaunch: () =>
                                  this.reportLaunch(registry, registryEventId),
                          }
                        : {}),
                },
                {
                    ...(options.environment ? { env: options.environment } : {}),
                    runs: this.store,
                    checkouts: this.checkouts,
                }
            );
            state.terminal = true;
            await this.store.update(options.id, {
                status:
                    code === 0 ? 'completed' : code === 130 ? 'cancelled' : 'failed',
                exit_code: code,
                finished_at: new Date().toISOString(),
            });
            return code;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await this.appendFailure(metadata, message).catch(() => undefined);
            state.terminal = true;
            await this.store
                .update(options.id, {
                    status: 'failed',
                    exit_code: 1,
                    finished_at: new Date().toISOString(),
                })
                .catch(() => {});
            return 1;
        } finally {
            state.terminal = true;
            requests.rejectAll();
            controlAbort.abort();
            await controls.catch(() => {});
            await new RunControl(this.connection, options.id)
                .rejectPending(
                    'run_terminal',
                    'Workbench run is no longer accepting input'
                )
                .catch(() => {});
            stopExternalSignal();
        }
    }

    async executeDetached(id: string): Promise<number> {
        return this.execute({ id });
    }

    private interactiveWorker(id: string): InteractiveRunWorker {
        return new InteractiveRunWorker(
            this.home,
            this.connection,
            this.store,
            this.sessions,
            this.checkouts,
            id,
            {
                reportLaunch: (registry, idempotencyKey) =>
                    this.reportLaunch(registry, idempotencyKey),
            }
        );
    }

    private async reportLaunch(
        registry: CatalogRegistryReference,
        idempotencyKey: string
    ): Promise<void> {
        await this.telemetry.report({
            registry,
            kind: 'run',
            idempotencyKey,
        });
    }

    private async appendFailure(
        run: StoredRun,
        message: string
    ): Promise<WorkbenchEvent | undefined> {
        // Another writer can take the next sequence between the read and the append.
        for (let attempt = 1; ; attempt += 1) {
            const last = (await this.store.readEvents(run.id)).at(-1);
            if (
                last?.type === 'run.completed' ||
                last?.type === 'run.failed' ||
                last?.type === 'run.cancelled'
            ) {
                return undefined;
            }
            try {
                return await new RunEvents({
                    runId: run.id,
                    runner: run.runner,
                    initialSequence: last?.sequence ?? 0,
                    onEvent: (event) => this.store.appendEvent(run.id, event),
                }).emit('run.failed', { message });
            } catch (error) {
                if (
                    !(error instanceof DuplicateEventSequenceError) ||
                    attempt >= FAILURE_APPEND_ATTEMPTS
                )
                    throw error;
            }
        }
    }

    private async processControls(
        id: string,
        controller: AbortController,
        signal: AbortSignal,
        state: { terminal: boolean },
        requests: NativeRequests
    ): Promise<void> {
        const control = new RunControl(this.connection, id);
        while (!signal.aborted) {
            const request = await control.receive(signal);
            if (!request) continue;
            if (state.terminal) {
                await this.rejectControl(control, request, 'run_terminal');
            } else if (request.kind === 'authentication') {
                await requests.answerAuthentication(request, control);
            } else if (request.kind === 'cancel') {
                controller.abort();
                await control.resolve(request, {
                    outcome: 'accepted',
                    disposition: 'cancellation_requested',
                });
            } else {
                await this.rejectControl(control, request, 'run_not_interactive');
            }
        }
    }

    private rejectControl(
        control: RunControl,
        request: RunControlRequest,
        code: string
    ): Promise<unknown> {
        return control.resolve(request, {
            outcome: 'rejected',
            code,
            message:
                code === 'run_terminal'
                    ? 'Workbench run is no longer accepting input'
                    : 'Workbench run is not interactive',
        });
    }

    private forwardAbort(
        signal: AbortSignal | undefined,
        controller: AbortController
    ): () => void {
        if (!signal) return () => {};
        const abort = () => controller.abort(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        return () => signal.removeEventListener('abort', abort);
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
