import type { EvalV2Check } from './contracts.js';

export interface EvalV2JudgeAnswer {
    id: string;
    answer: 'yes' | 'no' | 'unclear';
    reason: string;
    evidence: string[];
}

/** Each invalid or duplicated id stays open without discarding valid siblings. */
export class EvalV2JudgeAnswers {
    read(text: string, checks: EvalV2Check[]): Map<string, EvalV2JudgeAnswer> {
        const known = new Set(
            checks.flatMap((check) => ('judge' in check ? [check.id] : []))
        );
        const answers = new Map<string, EvalV2JudgeAnswer>();
        const seen = new Set<string>();
        for (const value of this.values(text)) {
            if (!this.object(value) || !Array.isArray(value.answers)) continue;
            for (const item of value.answers) {
                if (
                    !this.object(item) ||
                    typeof item.id !== 'string' ||
                    !known.has(item.id)
                )
                    continue;
                if (seen.has(item.id)) {
                    answers.delete(item.id);
                    continue;
                }
                seen.add(item.id);
                if (
                    !['yes', 'no', 'unclear'].includes(String(item.answer)) ||
                    !this.text(item.reason, 500) ||
                    !Array.isArray(item.evidence) ||
                    item.evidence.length < 1 ||
                    item.evidence.length > 10 ||
                    !item.evidence.every((piece) => this.text(piece, 1000))
                )
                    continue;
                if (
                    item.answer !== 'yes' &&
                    item.answer !== 'no' &&
                    item.answer !== 'unclear'
                )
                    continue;
                answers.set(item.id, {
                    id: item.id,
                    answer: item.answer,
                    reason: item.reason,
                    evidence: item.evidence,
                });
            }
        }
        return answers;
    }

    private *values(text: string): Generator<unknown> {
        // Balanced JSON extraction accepts prose and fences without a greedy regex.
        for (let start = 0; start < text.length; start++) {
            if (text[start] !== '{') continue;
            let depth = 0;
            let quoted = false;
            let escaped = false;
            for (let end = start; end < text.length; end++) {
                const char = text[end];
                if (quoted) {
                    if (escaped) escaped = false;
                    else if (char === '\\') escaped = true;
                    else if (char === '"') quoted = false;
                } else if (char === '"') quoted = true;
                else if (char === '{') depth++;
                else if (char === '}' && --depth === 0) {
                    try {
                        yield JSON.parse(text.slice(start, end + 1));
                    } catch {}
                    start = end;
                    break;
                }
            }
        }
    }

    private text(value: unknown, maximum: number): value is string {
        return (
            typeof value === 'string' &&
            value.trim().length > 0 &&
            [...value].length <= maximum
        );
    }

    private object(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
}
