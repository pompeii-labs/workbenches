import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { EvalV2JudgeGrade } from '../core/v2/judge.js';
import type { EvalV2ResultStep } from '../core/v2/resulttypes.js';
import type { EvalV2ScriptGrade } from '../core/v2/scripts.js';
import type { EvalV2StepResult } from './attempt.js';

/** Writes private records and exposes only eval-relative keys to the document. */
export class EvalV2Records {
    constructor(private readonly directory: string) {}

    async step(
        key: string,
        step: EvalV2StepResult,
        grade: EvalV2ScriptGrade,
        judge?: EvalV2JudgeGrade
    ): Promise<EvalV2ResultStep> {
        const final = `${key}/reply.txt`;
        const transcript = `${key}/transcript.json`;
        const tools = `${key}/tools.json`;
        await this.write(final, step.finalResponse);
        await this.write(transcript, JSON.stringify(step.transcript));
        await this.write(tools, JSON.stringify(step.toolRecords));
        const sessions = judge?.sessions ?? [];
        const subscription = sessions.some(
            (session) => session.charge?.billing === 'subscription'
        );
        const cost = sessions.some(
            (session) => (session.charge?.cost ?? session.cost) === null
        )
            ? null
            : sessions.reduce(
                  (sum, session) => sum + (session.charge?.cost ?? session.cost ?? 0),
                  0
              );
        return {
            answers: grade.answers.map((answer) => ({
                id: answer.id,
                source: answer.source ?? 'script',
                optional: answer.optional,
                pass: answer.pass,
                note: answer.note ?? null,
                reason: answer.reason ?? null,
                evidence: answer.evidence ?? (answer.output ? [answer.output] : []),
            })),
            ended: step.complete
                ? 'completed'
                : step.code === 124
                  ? 'timeout'
                  : 'failed',
            agent: step.charge,
            judge: {
                billing: subscription
                    ? 'subscription'
                    : sessions.length
                      ? 'api'
                      : 'none',
                cost: subscription ? 0 : cost,
                estimate: sessions.some((session) => session.charge?.estimate === null)
                    ? null
                    : sessions.reduce(
                          (sum, session) =>
                              sum + (session.charge?.estimate ?? session.cost ?? 0),
                          0
                      ),
            },
            tokens: {
                input: step.usage.input,
                output: step.usage.output,
                cache_read: step.usage.cache_read,
                cache_write: step.usage.cache_write,
                reasoning: step.usage.reasoning,
                judge_input: judge?.input ?? 0,
                judge_output: judge?.output ?? 0,
            },
            time_ms: step.wallTimeMs + (judge?.timeMs ?? 0),
            rejected_permissions: step.rejectedPermissions,
            work: step.archive?.path
                ? { key: this.key(step.archive.path), omitted: step.archive.omitted }
                : null,
            final_reply: final,
            transcript,
            tool_output: tools,
            judge_records: sessions.flatMap((session) =>
                session.records ? [this.key(session.records)] : []
            ),
            judge_evidence: await this.files(`${key}/judge/evidence`),
            judge_transcripts: sessions.flatMap((session) =>
                session.transcript ? [this.key(session.transcript)] : []
            ),
            judge_tool_output: sessions.flatMap((session) =>
                session.toolOutput ? [this.key(session.toolOutput)] : []
            ),
        };
    }

    private key(path: string): string {
        const key = relative(this.directory, path).split('\\').join('/');
        if (key.startsWith('../') || key.startsWith('/'))
            throw new Error('Record outside evaluation');
        return key;
    }

    private async write(key: string, text: string): Promise<void> {
        await mkdir(dirname(join(this.directory, key)), {
            recursive: true,
            mode: 0o700,
        });
        await writeFile(join(this.directory, key), text, { mode: 0o600 });
    }

    private async files(key: string): Promise<string[]> {
        const entries = await readdir(join(this.directory, key), {
            withFileTypes: true,
        }).catch(() => []);
        const files: string[] = [];
        for (const entry of entries) {
            const child = `${key}/${entry.name}`;
            if (entry.isDirectory()) files.push(...(await this.files(child)));
            else if (entry.isFile()) {
                await chmod(join(this.directory, child), 0o600);
                files.push(child);
            }
        }
        return files;
    }
}
