import { EvalBudget } from './budget.js';
import { WorkbenchError } from './error.js';
import type { EvalOrder } from './order.js';
import type { EvalCharge, EvalResultAttempt } from './resulttypes.js';

export interface EvalAttemptHost {
    run(
        slot: ReturnType<EvalOrder['at']>,
        tries: number,
        charge: (charge: EvalCharge, call: string) => void,
        signal?: AbortSignal
    ): Promise<{ attempt: EvalResultAttempt; beforeWork: boolean }>;
}

export interface EvalSuiteStore {
    save(
        attempts: EvalResultAttempt[],
        status: 'running' | 'completed' | 'cancelled' | 'failed',
        ended: string | null
    ): Promise<void>;
}

/** Owns scheduling, shared spending and prework recovery without assuming a host. */
export class EvalSuite {
    private readonly budget: EvalBudget;
    private readonly rows = new Map<number, EvalResultAttempt>();
    private readonly streaks = new Map<string, { reason: string; count: number }>();
    private next = 0;
    private writes = Promise.resolve();

    constructor(
        private readonly order: EvalOrder,
        private readonly parallel: number,
        private readonly host: EvalAttemptHost,
        private readonly store: EvalSuiteStore,
        private readonly clock: () => string,
        maximum?: number
    ) {
        if (!Number.isSafeInteger(parallel) || parallel < 1)
            throw new WorkbenchError(
                'EVAL_OPTIONS_INVALID',
                'Parallel attempts must be a positive integer'
            );
        this.budget = new EvalBudget(maximum);
    }

    async run(signal?: AbortSignal) {
        await this.save('running');
        const workers = await Promise.allSettled(
            Array.from({ length: Math.min(this.parallel, this.order.attempts) }, () =>
                this.worker(signal)
            )
        );
        const failure = workers.find((row) => row.status === 'rejected');
        const status = signal?.aborted ? 'cancelled' : failure ? 'failed' : 'completed';
        for (let index = 0; index < this.order.attempts; index++) {
            if (this.rows.has(index)) continue;
            this.rows.set(
                index,
                this.skipped(
                    index,
                    signal?.aborted ? 'Evaluation cancelled' : 'Evaluation interrupted'
                )
            );
        }
        await this.save(status);
        if (failure?.status === 'rejected') throw failure.reason;
        return { status, attempts: this.attempts() };
    }

    private async worker(signal?: AbortSignal): Promise<void> {
        while (this.next < this.order.attempts && !signal?.aborted) {
            const index = this.next++;
            const slot = this.order.at(index);
            const streak = this.streaks.get(slot.setup);
            const reason =
                streak && streak.count >= 3 ? streak.reason : this.budget.reason;
            if (reason) {
                this.rows.set(index, this.skipped(index, reason));
                await this.save('running');
                continue;
            }
            let result: Awaited<ReturnType<EvalAttemptHost['run']>> | undefined;
            for (let tries = 1; tries <= 2; tries++) {
                result = await this.host.run(
                    slot,
                    tries,
                    (charge, call) => this.budget.charge(charge, call),
                    signal
                );
                result.attempt.tries = tries;
                if (!result.beforeWork || tries === 2 || signal?.aborted) break;
            }
            if (!result) throw new Error('Attempt returned no result');
            if (result.beforeWork) {
                const streak = this.streaks.get(slot.setup);
                const reason = result.attempt.reason ?? 'Attempt broke before work';
                this.streaks.set(slot.setup, {
                    reason,
                    count: streak?.reason === reason ? streak.count + 1 : 1,
                });
            } else this.streaks.delete(slot.setup);
            this.rows.set(index, result.attempt);
            await this.save('running');
        }
    }

    private skipped(index: number, reason: string): EvalResultAttempt {
        const slot = this.order.at(index);
        return {
            case: slot.entry.name,
            setup: slot.setup,
            number: slot.trial,
            tries: 0,
            status: 'not_run',
            reason,
            steps: [],
        };
    }

    private attempts(): EvalResultAttempt[] {
        return [...this.rows]
            .sort(([left], [right]) => left - right)
            .map(([, row]) => row);
    }

    private save(
        status: 'running' | 'completed' | 'cancelled' | 'failed'
    ): Promise<void> {
        const rows = this.attempts();
        const ended = status === 'running' ? null : this.clock();
        this.writes = this.writes.then(() => this.store.save(rows, status, ended));
        return this.writes;
    }
}
