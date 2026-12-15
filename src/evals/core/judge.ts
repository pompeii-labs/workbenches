import type { EvalCheck } from './contracts.js';
import { type EvalJudgeAnswer, EvalJudgeAnswers } from './judgeanswers.js';
import { EvalJudgeInstructions } from './judgeinstructions.js';
import { EvalJudgePrompt } from './judgeprompt.js';
import type { EvalCharge } from './resulttypes.js';

export interface EvalJudgeSessionResult {
    text: string;
    cost: number | null;
    charge?: EvalCharge;
    input: number;
    output: number;
    timeMs: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    problem?: string;
    records?: string;
    transcript?: string;
    toolOutput?: string;
    notes?: string[];
}

export interface EvalJudgeSession {
    run(request: {
        prompt: string;
        checks: Extract<EvalCheck, { judge: string }>[];
        signal?: AbortSignal;
    }): Promise<EvalJudgeSessionResult>;
}

export interface EvalJudgeGrade {
    passed: boolean | null;
    answers: EvalJudgeAnswer[];
    sessions: EvalJudgeSessionResult[];
    cost: number | null;
    input: number;
    output: number;
    timeMs: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    instructionsVersion: string;
}

/** Owns one step's decisions and the single fresh retry of only open statements. */
export class EvalJudge {
    constructor(
        private readonly session: EvalJudgeSession,
        private readonly mayStart: () => boolean = () => true,
        private readonly charged: (session: EvalJudgeSessionResult) => void = () => {}
    ) {}

    async grade(
        prompt: string,
        earlier: string[],
        checks: EvalCheck[],
        signal?: AbortSignal
    ): Promise<EvalJudgeGrade> {
        const statements = checks.filter(
            (check): check is Extract<EvalCheck, { judge: string }> => 'judge' in check
        );
        const answers = new Map<string, EvalJudgeAnswer>();
        const sessions: EvalJudgeSessionResult[] = [];
        for (let turn = 0; turn < 2; turn++) {
            signal?.throwIfAborted();
            const open = statements.filter(
                (check) => !['yes', 'no'].includes(answers.get(check.id)?.answer ?? '')
            );
            if (!open.length) break;
            if (!this.mayStart()) {
                for (const check of open)
                    answers.set(check.id, {
                        id: check.id,
                        answer: 'unclear',
                        reason: 'Judge session not started: cost cap or unknown cost.',
                        evidence: ['No further paid session was allowed.'],
                    });
                break;
            }
            let result: EvalJudgeSessionResult;
            const start = Date.now();
            try {
                result = await this.session.run({
                    prompt: new EvalJudgePrompt().build(prompt, earlier, open),
                    checks: open,
                    ...(signal ? { signal } : {}),
                });
            } catch (error) {
                signal?.throwIfAborted();
                result = {
                    text: '',
                    cost: null,
                    input: 0,
                    output: 0,
                    timeMs: Date.now() - start,
                    problem: error instanceof Error ? error.message : String(error),
                };
            }
            sessions.push(result);
            this.charged(result);
            const parsed = result.problem
                ? new Map<string, EvalJudgeAnswer>()
                : new EvalJudgeAnswers().read(result.text, open);
            for (const check of open)
                answers.set(
                    check.id,
                    parsed.get(check.id) ?? {
                        id: check.id,
                        answer: 'unclear',
                        reason: (
                            result.problem ?? 'No valid answer for this check.'
                        ).slice(0, 500),
                        evidence: [
                            'The session did not return a valid yes or no with reason and evidence.',
                        ],
                    }
                );
        }
        const ordered = statements.flatMap((check) => {
            const answer = answers.get(check.id);
            return answer ? [answer] : [];
        });
        return {
            passed: ordered.some((answer) => answer.answer === 'unclear')
                ? null
                : statements.every(
                      (check) =>
                          check.optional || answers.get(check.id)?.answer === 'yes'
                  ),
            answers: ordered,
            sessions,
            cost: sessions.some((session) => session.cost === null)
                ? null
                : sessions.reduce((total, session) => total + (session.cost ?? 0), 0),
            input: sessions.reduce((total, session) => total + session.input, 0),
            output: sessions.reduce((total, session) => total + session.output, 0),
            timeMs: sessions.reduce((total, session) => total + session.timeMs, 0),
            cacheRead: sessions.reduce(
                (total, session) => total + (session.cacheRead ?? 0),
                0
            ),
            cacheWrite: sessions.reduce(
                (total, session) => total + (session.cacheWrite ?? 0),
                0
            ),
            reasoning: sessions.reduce(
                (total, session) => total + (session.reasoning ?? 0),
                0
            ),
            instructionsVersion: EvalJudgeInstructions.version,
        };
    }
}
