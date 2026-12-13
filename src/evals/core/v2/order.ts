import { WorkbenchError } from '../error.js';
import type { EvalV2Case } from './contracts.js';

/** Computes attempt slots without allocating the schedule. */
export class EvalV2Order {
    readonly attempts: number;
    readonly sessions: number;

    constructor(
        private readonly cases: EvalV2Case[],
        private readonly setups: string[],
        private readonly trials: number
    ) {
        this.attempts = this.count(cases.length * setups.length * trials);
        this.sessions = this.count(
            cases.reduce(
                (total, entry) => total + ('steps' in entry ? entry.steps.length : 1),
                0
            ) *
                setups.length *
                trials
        );
        if (!Number.isSafeInteger(trials) || trials < 1)
            throw new WorkbenchError('EVAL_OPTIONS_INVALID', 'Invalid trial count');
    }

    at(index: number) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= this.attempts)
            throw new WorkbenchError('EVAL_SCHEDULE_INVALID', 'Invalid attempt index');
        const perCase = this.setups.length * this.trials;
        const entry = this.cases[Math.floor(index / perCase)];
        const setup = this.setups[index % this.setups.length];
        if (!entry || !setup)
            throw new WorkbenchError('EVAL_SCHEDULE_INVALID', 'Invalid attempt index');
        return {
            entry,
            setup,
            trial: Math.floor((index % perCase) / this.setups.length) + 1,
        };
    }

    private count(value: number): number {
        if (!Number.isSafeInteger(value) || value < 0)
            throw new WorkbenchError(
                'EVAL_OPTIONS_INVALID',
                'Session count is too large'
            );
        return value;
    }
}
