import { WorkbenchError } from './error.js';

export class EvalJudgeFailure extends WorkbenchError {
    constructor(
        readonly cost: number | null,
        readonly inputTokens: number,
        readonly outputTokens: number,
        readonly cost_unknown?: true
    ) {
        super(
            'EVAL_JUDGE_FAILED',
            'Judge answer was refused, truncated, invalid, or unavailable after grading'
        );
    }
}
