import { join } from 'node:path';
import type { ResolvedRunnerConfiguration } from '../models/routing.js';
import type { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRunner } from '../runners/runner.js';
import {
    type RunnerSession,
    type RunnerToolRecord,
    TRUNCATED_REASON,
} from '../runners/session.js';
import { RunEvents, type WorkbenchEvent } from '../runs/events.js';
import { TRUNCATION_RECOVERY_PROMPT } from '../runs/interactive-run.js';
import { ExecutionPreparation } from '../runs/preparation.js';
import { RunStore } from '../runs/store.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type { RuntimeRegistry } from '../runtimes/registry.js';
import type { ResolvedWorkbench } from '../types.js';
import { WorkbenchWorkspaces } from '../workbench/workspaces.js';
import { WorkbenchError } from './core/error.js';
import type { EvalTrial } from './core/result.js';
import { EvalReply, type EvalUsage } from './reply.js';

export interface EvalExecutionDependencies {
    transcripts?: { write(trial: EvalTrial, events: WorkbenchEvent[]): Promise<void> };
    images?: { resolve(reference: string): Promise<string> };
    environment: Record<string, string | undefined>;
    gradingEnvironment?: Record<string, string | undefined>;
    runtimes: Pick<RuntimeRegistry, 'resolve'>;
    runners: Pick<RunnerRegistry, 'resolve'>;
    home: string;
    connection?: string;
    onPrepared?: (configuration: ResolvedRunnerConfiguration) => Promise<void>;
    onEvent?: (event: WorkbenchEvent) => Promise<void> | void;
    onCommandProcess?: (pid: number) => () => void;
}

/** Owns one agent runtime until its finished workspace has been handed off. */
export class EvalExecution {
    private readonly preparation: ExecutionPreparation;
    private prepared: Awaited<ReturnType<ExecutionPreparation['prepare']>> | undefined;
    private readonly events: RunEvents;
    private readonly reply = new EvalReply();
    readonly transcriptEvents: WorkbenchEvent[] = [];
    readonly toolRecords: RunnerToolRecord[] = [];
    didWork = false;
    permissionRejections = 0;
    readonly rejectedPermissions = new Set<string>();
    agentTimeMs = 0;
    ended: 'completed' | 'timeout' | 'failed' | 'cancelled' | null = null;

    constructor(
        private readonly workbench: ResolvedWorkbench,
        workspaceDirectory: string,
        private readonly dependencies: EvalExecutionDependencies,
        baselineDirectory: string,
        private readonly promptDeadline = false
    ) {
        this.events = new RunEvents({
            runId: RunStore.createId(),
            runner: workbench.manifest.runner,
            onEvent: async (event) => {
                this.observe(event);
                await dependencies.onEvent?.(event);
            },
        });
        this.preparation = new ExecutionPreparation(
            {
                workbench,
                workspaceDirectory,
                home: dependencies.home,
                events: this.events,
                mode: 'session',
                captureOutcomes: false,
                ...(dependencies.connection
                    ? { connection: dependencies.connection }
                    : {}),
                assets: [
                    {
                        path: join(workspaceDirectory, '.git'),
                        access: 'read-write',
                        git: true,
                    },
                    { path: baselineDirectory, access: 'read-only' },
                ],
            },
            dependencies
        );
    }

    async prepare(): Promise<void> {
        await new WorkbenchWorkspaces().validate(this.workbench, []);
        this.prepared = await this.preparation.prepare();
        await this.dependencies.onPrepared?.(this.prepared.configuration);
    }

    get runtime(): PreparedRuntime {
        if (!this.prepared)
            throw new WorkbenchError(
                'EVAL_EXECUTION_NOT_READY',
                'Prepare execution first'
            );
        return this.prepared.runtime;
    }

    get runner(): PreparedRunner {
        if (!this.prepared)
            throw new WorkbenchError(
                'EVAL_EXECUTION_NOT_READY',
                'Prepare execution first'
            );
        return this.prepared.runner;
    }

    get configuration(): ResolvedRunnerConfiguration {
        if (!this.prepared)
            throw new WorkbenchError(
                'EVAL_EXECUTION_NOT_READY',
                'Prepare execution first'
            );
        return this.prepared.configuration;
    }

    async version(executable: string): Promise<string> {
        const result = await this.runtime.execute(
            this.runner.native(this.runtime, [executable, '--version'])
        );
        if (result.code !== 0 || !result.stdout.trim())
            throw new WorkbenchError(
                'EVAL_RUNNER_VERSION_FAILED',
                'Could not pin the runner version'
            );
        return result.stdout.trim();
    }

    async run(prompt: string, timeoutMinutes: number, signal?: AbortSignal) {
        let session: RunnerSession | undefined;
        let expired = false;
        let failed = false;
        let expire: ((error: WorkbenchError) => void) | undefined;
        let prompted: number | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            expire = reject;
        });
        void deadline.catch(() => {});
        const abort = () => {
            if (session) this.ended = 'cancelled';
            try {
                void session?.cancelTurn().catch(() => {});
            } catch {}
            expire?.(new WorkbenchError('EVAL_CANCELLED', 'Evaluation cancelled'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let limit: ReturnType<typeof setTimeout> | undefined;
        const startDeadline = () => {
            limit = setTimeout(() => {
                expired = true;
                if (session) this.ended = 'timeout';
                try {
                    void session?.cancelTurn().catch(() => {});
                } catch {}
                expire?.(new WorkbenchError('EVAL_RUNNER_TIMEOUT', 'Runner timed out'));
            }, timeoutMinutes * 60000);
        };
        if (!this.promptDeadline) startDeadline();
        try {
            const opening = this.runner.startSession(this.runtime, {
                configuration: this.configuration,
                ...(this.prepared?.authentication
                    ? { authentication: this.prepared.authentication }
                    : {}),
                host: {
                    recordTool: (record) => {
                        this.toolRecords.push(record);
                    },
                    emit: async (event) => {
                        await this.events.emitDraft(event);
                    },
                    requestPermission: async (request) => {
                        this.permissionRejections++;
                        this.rejectedPermissions.add(request.action);
                        return 'reject';
                    },
                    requestQuestion: async () => ({ outcome: 'rejected' }),
                },
            });
            void opening
                .then((opened) => {
                    if (signal?.aborted || expired) return opened.close();
                })
                .catch(() => {});
            session = await Promise.race([opening, deadline]);
            this.ended = 'failed';
            if (expired)
                throw new WorkbenchError(
                    'EVAL_RUNNER_TIMEOUT',
                    'Runner timed out before starting the task'
                );
            await this.events.emit('turn.started', { index: 1 });
            prompted = performance.now();
            if (this.promptDeadline) startDeadline();
            let result = await Promise.race([session.prompt(prompt), deadline]);
            await this.events.emit('turn.completed', {
                index: 1,
                reason: result.reason ?? 'completed',
            });
            if (!expired && result.reason === TRUNCATED_REASON) {
                await this.events.emit('turn.started', {
                    index: 2,
                    recovery: TRUNCATED_REASON,
                });
                result = await Promise.race([
                    session.prompt(TRUNCATION_RECOVERY_PROMPT),
                    deadline,
                ]);
                await this.events.emit('turn.completed', {
                    index: 2,
                    reason: result.reason ?? 'completed',
                });
            }
            const complete =
                !expired &&
                result.reason !== TRUNCATED_REASON &&
                !['cancelled', 'error', 'failed'].includes(result.reason ?? '');
            this.ended = expired
                ? 'timeout'
                : result.reason === 'cancelled'
                  ? 'cancelled'
                  : complete
                    ? 'completed'
                    : 'failed';
            return {
                finalResponse: this.reply.finalResponse,
                complete,
                code: expired ? 124 : complete ? 0 : 1,
            };
        } catch (error) {
            if (signal?.aborted || !this.didWork) {
                failed = true;
                throw error;
            }
            return {
                finalResponse: this.reply.finalResponse,
                complete: false,
                code: expired ? 124 : 1,
            };
        } finally {
            if (prompted !== undefined)
                this.agentTimeMs = Math.round(performance.now() - prompted);
            signal?.removeEventListener('abort', abort);
            clearTimeout(limit);
            await session?.close().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }

    get usage(): EvalUsage {
        return this.reply.usage;
    }

    cleanup(): Promise<void> {
        return this.preparation.cleanup();
    }

    private observe(event: WorkbenchEvent): void {
        this.transcriptEvents.push(event);
        this.reply.consume(event);
        if (['tool.started', 'output.text', 'file.changed'].includes(event.type))
            this.didWork = true;
        if (this.usage.input || this.usage.output) this.didWork = true;
    }
}
