import type { EvalV2Check } from './contracts.js';
import type { EvalV2JudgeGrade } from './judge.js';

export interface EvalV2ScriptExecution {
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

export interface EvalV2ScriptAnswer {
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

export interface EvalV2ScriptProblem {
    check: string;
    message: string;
    output: string;
}

export interface EvalV2ScriptGrade {
    judging?: EvalV2JudgeGrade;
    passed: boolean | null;
    answers: EvalV2ScriptAnswer[];
    problems: EvalV2ScriptProblem[];
    judge: string[];
}

/** Owns script answer semantics, independent of files and command execution. */
export class EvalV2Scripts {
    constructor(private readonly execution: EvalV2ScriptExecution) {}

    async grade(
        checks: EvalV2Check[],
        timeoutMinutes: number,
        timeouts?: number[]
    ): Promise<EvalV2ScriptGrade> {
        const answers: EvalV2ScriptAnswer[] = [];
        const problems: EvalV2ScriptProblem[] = [];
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
                if (result.code === 126 || result.code === 127 || result.code < 0)
                    throw new Error(`command ended with exit ${result.code}`);
                if (check.id) {
                    const note =
                        result.code === 0
                            ? undefined
                            : output
                                  .split(/\r?\n/)
                                  .filter((line) => line.trim())
                                  .at(-1);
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
    ): Omit<EvalV2ScriptAnswer, 'output'>[] {
        if (source === undefined) throw new Error('RESULT is missing');
        const value: unknown = JSON.parse(source);
        if (
            !this.object(value) ||
            Object.keys(value).some((key) => key !== 'checks') ||
            !Array.isArray(value.checks) ||
            !value.checks.length
        )
            throw new Error('RESULT must contain a nonempty checks array only');
        const answers: Omit<EvalV2ScriptAnswer, 'output'>[] = [];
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
