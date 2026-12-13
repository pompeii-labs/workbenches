import type { EvalV2JudgeSessionResult } from './judge.js';

/** Started sessions may finish, but a cap or unread charge prevents another start. */
export class EvalV2Budget {
    private known = 0;
    private unknown = false;

    constructor(private readonly maximum?: number) {}

    mayStart(): boolean {
        return (
            this.maximum === undefined || (!this.unknown && this.known < this.maximum)
        );
    }

    charge(session: EvalV2JudgeSessionResult): void {
        if (session.cost === null) this.unknown = true;
        else this.known += session.cost;
    }
}
