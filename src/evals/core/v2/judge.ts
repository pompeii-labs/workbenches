import type { EvalV2Check } from './contracts.js';
import { type EvalV2JudgeAnswer, EvalV2JudgeAnswers } from './judgeanswers.js';
import { EvalV2JudgeInstructions } from './judgeinstructions.js';
import { EvalV2JudgePrompt } from './judgeprompt.js';
import type { EvalV2Charge } from './resulttypes.js';

export interface EvalV2JudgeSessionResult {
    text: string;
    cost: number | null;
    charge?: EvalV2Charge;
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

export interface EvalV2JudgeSession {
    run(request: {
        prompt: string;
        checks: Extract<EvalV2Check, { judge: string }>[];
        signal?: AbortSignal;
    }): Promise<EvalV2JudgeSessionResult>;
}

export interface EvalV2JudgeGrade {
    passed: boolean | null;
    answers: EvalV2JudgeAnswer[];
    sessions: EvalV2JudgeSessionResult[];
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
export class EvalV2Judge {
    constructor(
        private readonly session: EvalV2JudgeSession,
        private readonly mayStart: () => boolean = () => true,
        private readonly charged: (session: EvalV2JudgeSessionResult) => void = () => {}
    ) {}

    async grade(
        prompt: string,
        earlier: string[],
        checks: EvalV2Check[],
        signal?: AbortSignal
    ): Promise<EvalV2JudgeGrade> {
        const statements = checks.filter(
            (check): check is Extract<EvalV2Check, { judge: string }> =>
                'judge' in check
        );
        const answers = new Map<string, EvalV2JudgeAnswer>();
        const sessions: EvalV2JudgeSessionResult[] = [];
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
            let result: EvalV2JudgeSessionResult;
            const start = Date.now();
            try {
                result = await this.session.run({
                    prompt: new EvalV2JudgePrompt().build(prompt, earlier, open),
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
                ? new Map<string, EvalV2JudgeAnswer>()
                : new EvalV2JudgeAnswers().read(result.text, open);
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
            instructionsVersion: EvalV2JudgeInstructions.version,
        };
    }
}
