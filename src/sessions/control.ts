import type { Connection } from '../database/connection.js';
import type {
    RunnerQuestionPrompt,
    RunnerQuestionResponse,
} from '../runners/session.js';
import type { RunContinuation } from '../runs/continuation.js';
import type { RunControlReceipt } from '../runs/control.js';
import { RunControl } from '../runs/control.js';
import { RunControlRejected, StoredRunHandle } from '../runs/handle.js';
import { RunStore } from '../runs/store.js';
import type { RunSupervision } from '../runs/supervision.js';
import { RunTermination } from '../runs/termination.js';
import type { SessionLifecycle } from './lifecycle.js';
import type { SessionResolver } from './resolver.js';

export interface SessionInputResult {
    session_id: string;
    run_id: string;
    input_id: string;
    after_sequence: number;
    receipt?: RunControlReceipt;
}

export class SessionControl {
    constructor(
        private readonly connection: Connection,
        private readonly lifecycle: Pick<SessionLifecycle, 'resolve'>,
        private readonly runs: RunStore,
        private readonly supervision: Pick<RunSupervision, 'snapshot'>,
        private readonly continuation: Pick<RunContinuation, 'submit'>,
        private readonly resolver: Pick<SessionResolver, 'resolve'>
    ) {}

    async send(
        id: string,
        task: string,
        delivery: 'send' | 'steer' | 'queue' = 'send',
        /** The environment a continuation of a closed session runs with. */
        environment: Record<string, string | undefined> = process.env,
        /** The authentication a continuation of a closed session uses. */
        auth?: string
    ): Promise<SessionInputResult> {
        const activity = await this.lifecycle.resolve(id);
        const run = activity.run;
        if (RunStore.isTerminal(run.status)) {
            if (delivery !== 'send')
                throw new Error(
                    `${delivery} requires an active execution; use send to resume this session`
                );
            const target = await this.resolver.resolve(activity.id);
            try {
                const result = await this.continuation.submit({
                    ...target,
                    task,
                    delivery: 'send',
                    mode: 'detached',
                    environment,
                    ...(auth ? { auth } : {}),
                });
                return {
                    session_id: result.sessionId,
                    run_id: result.run.id,
                    input_id: result.inputId,
                    after_sequence: result.afterSequence,
                    ...(result.receipt ? { receipt: result.receipt } : {}),
                };
            } finally {
                await target.resolved.cleanup();
            }
        }
        if (auth)
            throw new Error(
                'An auth override cannot change an active Workbench execution'
            );
        const afterSequence =
            (await this.runs.readEvents(run.id)).at(-1)?.sequence ?? 0;
        const handle = new StoredRunHandle(this.runs, this.connection, run.id);
        const receipt =
            delivery === 'steer'
                ? await handle.steer(task)
                : delivery === 'queue'
                  ? await handle.followUp(task)
                  : await handle.send(task);
        return {
            session_id: activity.id,
            run_id: run.id,
            input_id: receipt.id,
            after_sequence: afterSequence,
            receipt,
        };
    }

    async answer(
        id: string,
        requestId: string,
        response: string
    ): Promise<SessionInputResult> {
        const activity = await this.lifecycle.resolve(id);
        const view = await this.supervision.snapshot(activity.run);
        const request = view.pending_requests.find(
            (pending) => pending.id === requestId
        );
        if (!request)
            throw new Error(
                `Input request is unknown or no longer pending: ${requestId}`
            );
        if (request.kind === 'authentication') {
            if (typeof request.details.request_id !== 'string')
                throw new Error(
                    'Complete authentication using the reported URL; answer cannot supply credentials for this request'
                );
            const receipt = await new RunControl(
                this.connection,
                activity.run.id
            ).submit({
                kind: 'authentication',
                authentication: { id: requestId, response },
            });
            if (receipt.outcome === 'rejected') throw new RunControlRejected(receipt);
            return {
                session_id: activity.id,
                run_id: activity.run.id,
                input_id: receipt.id,
                after_sequence: view.sequence,
                receipt,
            };
        }
        const handle = new StoredRunHandle(this.runs, this.connection, activity.run.id);
        let receipt: RunControlReceipt;
        if (request.kind === 'permission') {
            const decision =
                response === 'allow'
                    ? 'allow_once'
                    : response === 'deny'
                      ? 'reject'
                      : response;
            if (
                (decision !== 'allow_once' &&
                    decision !== 'allow_always' &&
                    decision !== 'reject') ||
                !Array.isArray(request.details.options) ||
                !request.details.options.includes(decision)
            ) {
                throw new Error(
                    'Permission response must be allow, deny, or an offered permission option'
                );
            }
            receipt = await handle.respondToPermission(requestId, decision);
        } else {
            receipt = await handle.respondToQuestion(
                requestId,
                questionResponse(request.details.questions, response)
            );
        }
        return {
            session_id: activity.id,
            run_id: activity.run.id,
            input_id: receipt.id,
            after_sequence: view.sequence,
            receipt,
        };
    }

    /** Stops the session's active run and waits until its worker acknowledges. */
    async cancel(
        id: string,
        termination: Pick<RunTermination, 'stop'> = new RunTermination(this.runs)
    ): Promise<{ session_id: string; run_id: string }> {
        const activity = await this.lifecycle.resolve(id);
        if (RunStore.isTerminal(activity.run.status)) {
            throw new Error(
                `Workbench session is already ${activity.run.status}: ${activity.id}`
            );
        }
        const waiting = new AbortController();
        try {
            const acknowledgement = async () => {
                await new StoredRunHandle(
                    this.runs,
                    this.connection,
                    activity.run.id
                ).cancel('requested', waiting.signal);
                for await (const _event of this.runs.follow(activity.run.id, {
                    signal: waiting.signal,
                })) {
                    // Give the worker its normal opportunity to finalize the run.
                }
                return true;
            };
            const acknowledged = await Promise.race([
                acknowledgement().catch(() => false),
                this.connection.delay(30_000, waiting.signal).then(() => false),
            ]);
            if (!acknowledged) {
                waiting.abort();
                await termination.stop(activity.run.id, 'cancelled');
            }
        } finally {
            waiting.abort();
        }
        const finished = await this.runs.read(activity.run.id);
        if (finished.status !== 'cancelled') {
            throw new Error(
                `Workbench session finished as ${finished.status} before it stopped: ${activity.id}`
            );
        }
        return { session_id: activity.id, run_id: activity.run.id };
    }
}

function questionResponse(value: unknown, response: string): RunnerQuestionResponse {
    if (response === '--reject') return { outcome: 'rejected' };
    if (!Array.isArray(value) || value.length === 0)
        throw new Error('Question request has no prompts');
    const questions = value as RunnerQuestionPrompt[];
    let answers: unknown = [[response]];
    if (response.trimStart().startsWith('[')) {
        try {
            answers = JSON.parse(response);
        } catch {
            throw new Error('Question response must be valid JSON string arrays');
        }
    }
    if (!Array.isArray(answers) || answers.length !== questions.length)
        throw new Error('Answer every question using a JSON array of string arrays');
    for (let index = 0; index < questions.length; index++) {
        const question = questions[index];
        const answer: unknown = answers[index];
        if (
            !question ||
            !Array.isArray(answer) ||
            !answer.length ||
            (!question.multiple && answer.length !== 1) ||
            !answer.every(
                (entry) =>
                    typeof entry === 'string' &&
                    entry.trim() &&
                    (question.custom ||
                        question.options.some((option) => option.label === entry))
            )
        ) {
            throw new Error(
                'Question response does not match the offered options or selection count'
            );
        }
    }
    return { outcome: 'answered', answers: answers as string[][] };
}
