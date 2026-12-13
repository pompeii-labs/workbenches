import { WorkbenchError } from './error.js';

/** Stops new paid calls when an unread charge makes a cap unenforceable. */
export class EvalCostGuard {
    private unknown = false;

    constructor(private readonly maxCost?: number) {}

    record(unknown: boolean | undefined): void {
        if (unknown) this.unknown = true;
    }

    get stopped(): boolean {
        return this.maxCost !== undefined && this.unknown;
    }

    check(): void {
        if (this.stopped)
            throw new WorkbenchError(
                'EVAL_COST_UNKNOWN',
                'Evaluation stopped because a cost was unknown; the cost cap cannot be kept'
            );
    }
}
