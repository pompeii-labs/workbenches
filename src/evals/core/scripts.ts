import type { EvalCheck } from './contracts.js';
import type { EvalJudgeGrade } from './judge.js';

export interface EvalScriptExecution {
    run(
        command: string,
        timeoutMs: number,
        reported: boolean
    ): Promise<{
        code: number;
        output: string;
        result?: string;
        signal?: string;
    }>;
}

export interface EvalScriptAnswer {
    checkIndex?: number;
    source?: 'script' | 'judge';
    reason?: string;
    evidence?: string[];
    id: string;
    pass: boolean | null;
    optional: boolean;
    note?: string;
    output: string;
}

export interface EvalScriptProblem {
    check: string;
    message: string;
    output: string;
}

export interface EvalScriptGrade {
    judging?: EvalJudgeGrade;
    passed: boolean | null;
    answers: EvalScriptAnswer[];
    problems: EvalScriptProblem[];
    judge: string[];
}

/** Owns script answer semantics, independent of files and command execution. */
export class EvalScripts {
    constructor(private readonly execution: EvalScriptExecution) {}

    async grade(
        checks: EvalCheck[],
        timeoutMinutes: number,
        timeouts?: number[]
    ): Promise<EvalScriptGrade> {
        const answers: EvalScriptAnswer[] = [];
        const problems: EvalScriptProblem[] = [];
        const ids = new Set(checks.flatMap((check) => (check.id ? [check.id] : [])));
        for (const [checkIndex, check] of checks.entries()) {
            if (!('run' in check)) continue;
            const name = check.id ?? check.run;
            let output = '';
            try {
                const result = await this.execution.run(
                    check.run,
                    (timeouts?.[checkIndex] ?? timeoutMinutes) * 60000,
                    !check.id
                );
                output = this.tail(result.output);
                if (result.signal)
                    throw new Error(`command terminated by signal ${result.signal}`);
                if (result.code === 125) {
                    const cause = evalCheckCause(result.output);
                    throw new Error(
                        `check reported it could not grade${cause ? `: ${cause}` : ''}`
                    );
                }
                if (result.code === 126 || result.code === 127 || result.code < 0)
                    throw new Error(`command ended with exit ${result.code}`);
                if (check.id) {
                    const note =
                        result.code === 0 ? undefined : evalCheckCause(result.output);
                    answers.push({
                        checkIndex,
                        id: check.id,
                        pass: result.code === 0,
                        optional: check.optional,
                        ...(note === undefined ? {} : { note }),
                        output,
                    });
                } else {
                    if (result.code !== 0)
                        throw new Error(
                            `reporting command ended with exit ${result.code}`
                        );
                    for (const answer of this.parse(result.result, ids))
                        answers.push({ ...answer, checkIndex, output });
                }
            } catch (error) {
                if (
                    error instanceof Error &&
                    'output' in error &&
                    typeof error.output === 'string'
                )
                    output = this.tail(error.output);
                problems.push({
                    check: name,
                    message: `${name}: ${error instanceof Error ? error.message : String(error)}`,
                    output,
                });
            }
        }
        return {
            passed: problems.length
                ? null
                : answers.every((answer) => answer.optional || answer.pass),
            answers,
            problems,
            judge: checks.flatMap((check) => ('judge' in check ? [check.id] : [])),
        };
    }

    private parse(
        source: string | undefined,
        ids: Set<string>
    ): Omit<EvalScriptAnswer, 'output'>[] {
        if (source === undefined) throw new Error('RESULT is missing');
        const value: unknown = JSON.parse(source);
        if (
            !this.object(value) ||
            Object.keys(value).some((key) => key !== 'checks') ||
            !Array.isArray(value.checks) ||
            !value.checks.length
        )
            throw new Error('RESULT must contain a nonempty checks array only');
        const answers: Omit<EvalScriptAnswer, 'output'>[] = [];
        const added = new Set<string>();
        for (const check of value.checks) {
            if (
                !this.object(check) ||
                Object.keys(check).some(
                    (key) => !['id', 'pass', 'note', 'optional'].includes(key)
                ) ||
                typeof check.id !== 'string' ||
                !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(check.id)
            )
                throw new Error('RESULT check has invalid keys or id');
            if (ids.has(check.id) || added.has(check.id))
                throw new Error(`RESULT duplicates id ${check.id}`);
            if (typeof check.pass !== 'boolean')
                throw new Error(`RESULT ${check.id}: pass must be boolean`);
            if ('optional' in check && typeof check.optional !== 'boolean')
                throw new Error(`RESULT ${check.id}: optional must be boolean`);
            if (
                'note' in check &&
                (typeof check.note !== 'string' || [...check.note].length > 2000)
            )
                throw new Error(
                    `RESULT ${check.id}: note must be text of at most 2000 characters`
                );
            added.add(check.id);
            answers.push({
                id: check.id,
                pass: check.pass,
                optional: check.optional === true,
                ...(typeof check.note === 'string' ? { note: check.note } : {}),
            });
        }
        for (const id of added) ids.add(id);
        return answers;
    }

    private object(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    private tail(text: string): string {
        const bytes = new TextEncoder().encode(text);
        let start = Math.max(0, bytes.length - 16384);
        while (start < bytes.length) {
            const byte = bytes[start];
            if (byte === undefined || (byte & 0xc0) !== 0x80) break;
            start++;
        }
        return new TextDecoder().decode(bytes.subarray(start));
    }
}

export function evalCheckCause(output: string): string | undefined {
    const lines = output.split(/\r?\n/).filter((line) => line.trim());
    return (
        lines.find(
            (line) =>
                !/\bscript\s+["'][^"']+["']\s+exited with code \d+\b/i.test(line) &&
                !/^\s*(\(pass\)|✓|✔|pass\b|ok\b)|\b0 (errors?|fail(s|ed|ures?)?)\b/i.test(
                    line
                ) &&
                /error|fail|assert|expected|cannot|not found|exception|^\s*at /i.test(
                    line
                )
        ) ?? lines.at(-1)
    );
}
