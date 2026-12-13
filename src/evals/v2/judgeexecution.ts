import type { RunnerSession, RunnerToolRecord } from '../../runners/session.js';
import { RunEvents, type WorkbenchEvent } from '../../runs/events.js';
import { ExecutionPreparation } from '../../runs/preparation.js';
import { RunStore } from '../../runs/store.js';
import type { PreparedRuntime } from '../../runtimes/contracts.js';
import type { ResolvedWorkbench } from '../../types.js';
import type { EvalV2Inspection } from '../core/v2/planner.js';
import type { EvalExecutionDependencies } from '../execution.js';
import { EvalReply } from '../reply.js';

/** One native judge session, with a fixed deadline and full private records. */
export class EvalV2JudgeExecution {
    private readonly reply = new EvalReply();
    private readonly events: WorkbenchEvent[] = [];
    private readonly tools: RunnerToolRecord[] = [];
    private readonly preparation: ExecutionPreparation;
    private readonly eventStream: RunEvents;
    private readonly controller = new AbortController();
    private prepared: Awaited<ReturnType<ExecutionPreparation['prepare']>> | undefined;
    runnerVersion: string | undefined;
    ended: 'completed' | 'timeout' | 'failed' | 'cancelled' | null = null;
    readonly refusedPermissions = new Set<string>();
    private readonly executable: string;

    constructor(
        workbench: ResolvedWorkbench,
        workspace: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly expected?: EvalV2Inspection,
        private readonly timeoutMinutes = 30
    ) {
        this.executable = dependencies.runners.resolve(
            workbench.manifest.runner
        ).executable;
        this.eventStream = new RunEvents({
            runId: RunStore.createId(),
            runner: workbench.manifest.runner,
            onEvent: async (event) => {
                this.events.push(event);
                this.reply.consume(event);
                await dependencies.onEvent?.(event);
            },
        });
        this.preparation = new ExecutionPreparation(
            {
                workbench,
                workspaceDirectory: workspace,
                home: dependencies.home,
                mode: 'session',
                captureOutcomes: false,
                ...(dependencies.connection
                    ? { connection: dependencies.connection }
                    : {}),
                events: this.eventStream,
            },
            {
                ...dependencies,
                runtimes: {
                    resolve: (name) => {
                        const provider = dependencies.runtimes.resolve(name);
                        return {
                            name: provider.name,
                            placement: provider.placement,
                            prepare: (request) =>
                                provider.prepare({
                                    ...request,
                                    signal: request.signal
                                        ? AbortSignal.any([
                                              request.signal,
                                              this.controller.signal,
                                          ])
                                        : this.controller.signal,
                                }),
                        };
                    },
                },
            }
        );
    }

    async run(prompt: string, signal?: AbortSignal) {
        const start = performance.now();
        let session: RunnerSession | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort: (() => void) | undefined;
        let problem: string | undefined;
        let stopped = false;
        try {
            const deadline = new Promise<never>((_resolve, reject) => {
                const stop = (message: string, ended: 'timeout' | 'cancelled') => {
                    stopped = true;
                    if (session) this.ended = ended;
                    this.controller.abort(new Error(message));
                    void session?.cancelTurn().catch(() => {});
                    reject(new Error(message));
                };
                timer = setTimeout(
                    () =>
                        stop(
                            `Judge timed out after ${this.timeoutMinutes} minutes.`,
                            'timeout'
                        ),
                    this.timeoutMinutes * 60000
                );
                abort = () => stop('Evaluation cancelled.', 'cancelled');
                signal?.addEventListener('abort', abort, { once: true });
                if (signal?.aborted) abort();
            });
            const perform = async () => {
                const prepared = await this.preparation.prepare();
                this.prepared = prepared;
                await this.dependencies.onPrepared?.(prepared.configuration);
                const version = this.expected
                    ? undefined
                    : await prepared.runtime.execute(
                          prepared.runner.native(prepared.runtime, [
                              this.executable,
                              '--version',
                          ])
                      );
                if (version?.code === 0)
                    this.runnerVersion = version.stdout.trim() || undefined;
                const actual = prepared.configuration;
                const expected = this.expected;
                if (
                    expected &&
                    (actual.provider !== expected.route.provider ||
                        actual.nativeProvider !== expected.route.nativeProvider ||
                        actual.nativeModel !== expected.route.nativeModel ||
                        actual.authenticationMethod !==
                            expected.route.authenticationMethod ||
                        (expected.image &&
                            prepared.runtime.preparation?.immutableReference !==
                                expected.image))
                )
                    throw new Error('Judge route or image changed after preflight.');
                signal?.throwIfAborted();
                this.controller.signal.throwIfAborted();
                session = await prepared.runner.startSession(prepared.runtime, {
                    configuration: actual,
                    ...(prepared.authentication
                        ? { authentication: prepared.authentication }
                        : {}),
                    host: {
                        emit: async (event) => {
                            await this.eventStream.emitDraft(event);
                        },
                        recordTool: (record) => {
                            this.tools.push(record);
                        },
                        requestPermission: async (request) => {
                            if (prepared.runtime.name !== 'local') return 'allow_once';
                            this.refusedPermissions.add(request.action);
                            return 'reject';
                        },
                        requestQuestion: async () => ({ outcome: 'rejected' }),
                    },
                });
                if (!stopped) this.ended = 'failed';
                if (this.controller.signal.aborted) {
                    await session.close();
                    this.controller.signal.throwIfAborted();
                }
                const ending = await session.prompt(prompt);
                if (!stopped && ending.reason === 'cancelled') this.ended = 'cancelled';
                if (
                    this.reply.failed ||
                    (ending.reason &&
                        ['length', 'cancelled', 'error', 'failed'].includes(
                            ending.reason
                        ))
                )
                    throw new Error(
                        `Judge session ended: ${ending.reason ?? 'failed'}`
                    );
                if (!stopped) this.ended = 'completed';
            };
            await Promise.race([perform(), deadline]);
        } catch (error) {
            problem = error instanceof Error ? error.message : String(error);
        } finally {
            clearTimeout(timer);
            if (abort) signal?.removeEventListener('abort', abort);
            await session?.close().catch((error) => {
                problem ??= String(error);
            });
        }
        const usage = this.reply.usage;
        const priced = this.events.some(
            (event) =>
                event.type === 'usage.updated' &&
                typeof event.data === 'object' &&
                event.data &&
                'cost_usd' in event.data &&
                typeof event.data.cost_usd === 'number' &&
                Number.isFinite(event.data.cost_usd) &&
                event.data.cost_usd >= 0
        );
        // A session that failed by itself before any answer, tool or token cost
        // nothing. One we stopped may have a request whose price never arrived.
        const unused =
            problem !== undefined &&
            !stopped &&
            usage.input + usage.output === 0 &&
            !this.events.some(({ type }) =>
                ['tool.started', 'output.text', 'file.changed'].includes(type)
            );
        const subscription =
            (this.expected?.route.authenticationMethod ??
                this.prepared?.configuration.authenticationMethod) === 'oauth';
        const estimate = unused ? 0 : priced ? usage.cost : null;
        const cost = subscription ? 0 : estimate;
        return {
            text: this.reply.finalResponse,
            charge: {
                billing: subscription ? ('subscription' as const) : ('api' as const),
                cost,
                estimate,
            },
            cost,
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cache_read,
            cacheWrite: usage.cache_write,
            reasoning: usage.reasoning,
            timeMs: Math.round(performance.now() - start),
            ...(problem ? { problem } : {}),
        };
    }

    get runtime(): PreparedRuntime | undefined {
        return this.prepared?.runtime;
    }

    get didWork(): boolean {
        return (
            this.reply.usage.input > 0 ||
            this.reply.usage.output > 0 ||
            this.events.some(({ type }) =>
                ['tool.started', 'output.text', 'file.changed'].includes(type)
            )
        );
    }

    records() {
        return { transcript: this.events, tools: this.tools };
    }

    cleanup(): Promise<void> {
        return this.preparation.cleanup();
    }
}
