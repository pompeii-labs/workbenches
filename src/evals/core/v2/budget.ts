import type { EvalV2JudgeSessionResult } from './judge.js';
import type { EvalV2Charge } from './resulttypes.js';

/** Started sessions may finish, but a cap or unread charge prevents another start. */
export class EvalV2Budget {
    private known = 0;
    private unknown: string | undefined;

    constructor(private readonly maximum?: number) {}

    mayStart(): boolean {
        return (
            this.maximum === undefined || (!this.unknown && this.known < this.maximum)
        );
    }

    charge(session: EvalV2Charge | EvalV2JudgeSessionResult, call = 'judge'): void {
        const charge = 'charge' in session && session.charge ? session.charge : session;
        if ('billing' in charge && charge.billing !== 'api') return;
        if (charge.cost === null) this.unknown ??= call;
        else this.known += charge.cost;
    }

    get reason(): string | null {
        if (this.mayStart()) return null;
        return this.unknown
            ? `Unknown cost: ${this.unknown}`
            : 'Evaluation cost cap reached';
    }
}
