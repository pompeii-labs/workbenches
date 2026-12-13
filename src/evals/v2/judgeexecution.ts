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

    constructor(
        workbench: ResolvedWorkbench,
        workspace: string,
        dependencies: EvalExecutionDependencies,
        private readonly expected: EvalV2Inspection
    ) {
        this.eventStream = new RunEvents({
            runId: RunStore.createId(),
            runner: workbench.manifest.runner,
            onEvent: (event) => {
                this.events.push(event);
                this.reply.consume(event);
            },
        });
        this.preparation = new ExecutionPreparation(
            {
                workbench,
                workspaceDirectory: workspace,
                home: dependencies.home,
                mode: 'session',
                captureOutcomes: false,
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
        try {
            const deadline = new Promise<never>((_resolve, reject) => {
                const stop = (message: string) => {
                    this.controller.abort(new Error(message));
                    void session?.cancelTurn().catch(() => {});
                    reject(new Error(message));
                };
                timer = setTimeout(
                    () => stop('Judge timed out after 30 minutes.'),
                    30 * 60000
                );
                abort = () => stop('Evaluation cancelled.');
                signal?.addEventListener('abort', abort, { once: true });
                if (signal?.aborted) abort();
            });
            const perform = async () => {
                const prepared = await this.preparation.prepare();
                this.prepared = prepared;
                const actual = prepared.configuration;
                const expected = this.expected;
                if (
                    actual.provider !== expected.route.provider ||
                    actual.nativeProvider !== expected.route.nativeProvider ||
                    actual.nativeModel !== expected.route.nativeModel ||
                    actual.authenticationMethod !==
                        expected.route.authenticationMethod ||
                    (expected.image &&
                        prepared.runtime.preparation?.immutableReference !==
                            expected.image)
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
                        requestPermission: async () =>
                            prepared.runtime.name === 'local' ? 'reject' : 'allow_once',
                        requestQuestion: async () => ({ outcome: 'rejected' }),
                    },
                });
                if (this.controller.signal.aborted) {
                    await session.close();
                    this.controller.signal.throwIfAborted();
                }
                const ending = await session.prompt(prompt);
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
        return {
            text: this.reply.finalResponse,
            charge: {
                billing:
                    this.expected.route.authenticationMethod === 'oauth'
                        ? ('subscription' as const)
                        : ('api' as const),
                cost:
                    this.expected.route.authenticationMethod === 'oauth'
                        ? 0
                        : priced
                          ? usage.cost
                          : null,
                estimate: priced ? usage.cost : null,
            },
            cost:
                this.expected.route.authenticationMethod === 'oauth'
                    ? 0
                    : !priced
                      ? null
                      : usage.cost,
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

    records() {
        return { transcript: this.events, tools: this.tools };
    }

    cleanup(): Promise<void> {
        return this.preparation.cleanup();
    }
}
