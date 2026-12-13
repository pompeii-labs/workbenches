import type { EvalCase } from './contracts.js';
import { WorkbenchError } from './error.js';
import type { GradeResult } from './grade.js';
import type { EvalGrader } from './grader.js';
import type { EvalJudge } from './judge.js';
import { JudgeDiff } from './judgediff.js';
import { EvalJudgeFailure } from './judgefailure.js';
import { weightedScore } from './score.js';

export interface EvalAssessmentResult {
    cost_unknown?: true;
    grade: GradeResult;
    judgeScore?: number;
    judgeCost?: number | null;
    judgeInputTokens?: number;
    judgeOutputTokens?: number;
}

/** Captures judge input before checking so check writes never change the diff. */
export class EvalAssessment {
    constructor(
        private readonly check: Pick<EvalGrader, 'grade'>,
        private readonly diff: () => Promise<string>,
        private readonly judge?: Pick<EvalJudge, 'grade'>
    ) {}

    async grade(
        entry: EvalCase,
        reference: boolean,
        agent?: {
            finalResponse: string;
            checking(): void;
            judging(): void;
            diff(truncated: boolean): void;
        }
    ): Promise<EvalAssessmentResult> {
        let diff: JudgeDiff | undefined;
        if (reference && entry.rubric) {
            agent?.judging();
            diff = new JudgeDiff(await this.diff());
            agent?.diff(diff.truncated);
        }
        agent?.checking();
        const grade = await this.check.grade(entry);
        if (!diff || !entry.rubric) return { grade };
        agent?.judging();
        if (!this.judge)
            throw new WorkbenchError(
                'EVAL_JUDGE_MODEL_MISSING',
                'Judge connection is unavailable'
            );
        const judged = await this.judge.grade({
            prompt: entry.prompt,
            rubric: entry.rubric,
            diff: diff.text,
            diffTruncated: diff.truncated,
            finalResponse: agent?.finalResponse ?? '',
        });
        let combined: GradeResult;
        try {
            combined = grade.withJudge(judged.verdicts);
        } catch {
            throw new EvalJudgeFailure(
                judged.cost,
                judged.inputTokens,
                judged.outputTokens,
                judged.cost_unknown
            );
        }
        return {
            grade: combined,
            judgeScore: weightedScore(judged.verdicts),
            judgeCost: judged.cost,
            ...(judged.cost_unknown ? { cost_unknown: true } : {}),
            judgeInputTokens: judged.inputTokens,
            judgeOutputTokens: judged.outputTokens,
        };
    }
}
