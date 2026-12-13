import type { EvalV2Check } from './contracts.js';
import type { EvalV2JudgeGrade } from './judge.js';
import type { EvalV2ScriptGrade } from './scripts.js';

/** Keeps case order while combining observed script and judge decisions. */
export class EvalV2Grade {
    combine(
        checks: EvalV2Check[],
        scripts: EvalV2ScriptGrade,
        judge: EvalV2JudgeGrade
    ): EvalV2ScriptGrade {
        const answers = [...scripts.answers];
        const problems = [...scripts.problems];
        for (const check of checks) {
            if (!('judge' in check)) continue;
            const answer = judge.answers.find((answer) => answer.id === check.id) ?? {
                id: check.id,
                answer: 'unclear',
                reason: 'No judge answer.',
                evidence: ['No valid answer was returned.'],
            };
            if (answer.answer === 'unclear') {
                problems.push({
                    check: check.id,
                    message: `${check.id}: ${answer.reason}`,
                    output: answer.evidence.join('\n'),
                });
            }
            answers.push({
                id: answer.id,
                pass: answer.answer === 'unclear' ? null : answer.answer === 'yes',
                optional: check.optional,
                note: answer.reason,
                output: answer.evidence.join('\n'),
                source: 'judge',
                reason: answer.reason,
                evidence: answer.evidence,
            });
        }
        const ordered = checks.flatMap((check, index) => {
            if (!check.id)
                return scripts.answers.filter((answer) => answer.checkIndex === index);
            return answers.filter((answer) => answer.id === check.id);
        });
        return {
            passed: problems.length
                ? null
                : ordered.every((answer) => answer.optional || answer.pass),
            answers: ordered,
            problems,
            judge: [],
            judging: judge,
        };
    }
}
