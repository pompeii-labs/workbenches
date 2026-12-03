import type { PendingAuthentication } from '../auth/pending.js';
import type {
    RunnerPermissionDecision,
    RunnerPermissionRequest,
    RunnerQuestionRequest,
    RunnerQuestionResponse,
} from '../runners/session.js';
import { RunCancelledError } from './cancelled.js';
import type { RunControl, RunControlRequest } from './control.js';

export class NativeRequests {
    authentication: PendingAuthentication | undefined;

    interruptAuthentication(reason: string): void {
        this.authentication?.cancel(new RunCancelledError(reason));
    }

    async answerAuthentication(
        request: RunControlRequest,
        control: RunControl
    ): Promise<void> {
        try {
            const answer = request.authentication;
            if (!answer || this.authentication?.id !== answer.id)
                throw new Error('Authentication request is no longer active');
            await this.authentication.answer(answer.response);
            await control.resolve(request, {
                outcome: 'accepted',
                disposition: 'delivered',
            });
        } catch {
            await control.resolve(request, {
                outcome: 'rejected',
                code: 'authentication_unavailable',
                message: 'Authentication answer was not accepted',
            });
        }
    }
    readonly #permissions = new Map<
        string,
        (decision: RunnerPermissionDecision) => void
    >();
    readonly #questions = new Map<string, (response: RunnerQuestionResponse) => void>();

    waitForPermission(
        request: RunnerPermissionRequest
    ): Promise<RunnerPermissionDecision> {
        return new Promise((resolve) => {
            this.#permissions.get(request.id)?.('reject');
            this.#permissions.set(request.id, resolve);
        });
    }

    answerPermission(id: string, decision: RunnerPermissionDecision): boolean {
        const resolve = this.#permissions.get(id);
        if (!resolve) return false;
        this.#permissions.delete(id);
        resolve(decision);
        return true;
    }

    waitForQuestion(request: RunnerQuestionRequest): Promise<RunnerQuestionResponse> {
        return new Promise((resolve) => {
            this.#questions.get(request.id)?.({ outcome: 'rejected' });
            this.#questions.set(request.id, resolve);
        });
    }

    answerQuestion(id: string, response: RunnerQuestionResponse): boolean {
        const resolve = this.#questions.get(id);
        if (!resolve) return false;
        this.#questions.delete(id);
        resolve(response);
        return true;
    }

    /** Drops a request the runner withdrew, so a later answer finds it no longer active. */
    withdraw(id: string): void {
        this.#permissions.get(id)?.('reject');
        this.#permissions.delete(id);
        this.#questions.get(id)?.({ outcome: 'rejected' });
        this.#questions.delete(id);
    }

    rejectPermissions(): void {
        for (const resolve of this.#permissions.values()) resolve('reject');
        this.#permissions.clear();
    }

    rejectQuestions(): void {
        for (const resolve of this.#questions.values()) {
            resolve({ outcome: 'rejected' });
        }
        this.#questions.clear();
    }

    rejectAll(): void {
        this.authentication?.cancel();
        this.authentication = undefined;
        this.rejectPermissions();
        this.rejectQuestions();
    }
}
