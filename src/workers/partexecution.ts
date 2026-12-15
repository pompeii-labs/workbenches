import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EvalExecution, type EvalExecutionDependencies } from '../evals/execution.js';
import { DiskEvalFiles } from '../evals/files.js';
import { EvalFinishedWorkspace } from '../evals/finished.js';
import { EvalV2Archive } from '../evals/v2/archive.js';
import { EvalV2Grading } from '../evals/v2/grading.js';
import { EvalV2JudgeEvidence } from '../evals/v2/judgeevidence.js';
import { EvalV2JudgeExecution } from '../evals/v2/judgeexecution.js';
import { EvalV2JudgeWorkspace } from '../evals/v2/judgeworkspace.js';
import { EvalV2Output } from '../evals/v2/output.js';
import { EvalV2Patch } from '../evals/v2/patch.js';
import { EvalWorkspace } from '../evals/workspace.js';
import type { PreparedRuntime, RuntimePrepareRequest } from '../runtimes/contracts.js';
import type { ResolvedWorkbench } from '../types.js';
import type { WorkerEval, WorkerEvalGraded } from './evalprotocol.js';
import type { WorkerPartFiles } from './partfiles.js';
import { WorkerPartRedaction } from './redaction.js';

export interface WorkerPartResult {
    did_work: boolean;
    ended: 'completed' | 'timeout' | 'failed' | 'cancelled' | null;
    broken: string | null;
    omitted: string[];
    refused_permissions: string[];
    agent_ms: number;
    runner_version: string | null;
    notes: string[];
}

/** Runs a single assigned operation, using the local eval's execution and grading owners. */
export class WorkerPartExecution {
    private denyGithub = false;
    constructor(
        private readonly workbench: ResolvedWorkbench,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly files: WorkerPartFiles,
        private readonly root: string,
        private readonly output: string,
        private readonly credentials: string[]
    ) {}

    async run(
        part: WorkerEval,
        task: string,
        minutes: number,
        signal?: AbortSignal
    ): Promise<WorkerPartResult> {
        this.denyGithub = part.kind === 'agent' && part.start.kind === 'repository';
        const result: WorkerPartResult = {
            did_work: false,
            ended: null,
            broken: null,
            omitted: [],
            refused_permissions: [],
            agent_ms: 0,
            runner_version: null,
            notes: [],
        };
        await mkdir(this.output, { recursive: true, mode: 0o700 });
        if (part.kind !== 'scripts') await this.records([]);
        try {
            if (part.kind === 'scripts') {
                const graded = await this.graded(part, signal);
                const hidden = await this.files.archive(part.hidden, true, signal);
                const grade = await new EvalV2Grading(
                    this.workbench,
                    new DiskEvalFiles(),
                    '',
                    this.dependencies
                ).gradeFiles(
                    {
                        prompt: task,
                        timeoutMinutes: minutes,
                        checks: part.checks.map((check) => ({
                            run: check.run,
                            optional: check.optional ?? false,
                            ...(check.id ? { id: check.id } : {}),
                        })),
                    },
                    graded,
                    hidden,
                    signal,
                    part.checks.map((check) => check.timeout ?? minutes)
                );
                signal?.throwIfAborted();
                await this.json('scripts.json', grade);
            } else {
                const seed = await this.files.start(
                    part.start,
                    this.dependencies.environment,
                    signal
                );
                if (part.kind === 'agent')
                    await this.agent(seed, task, minutes, result, signal);
                else {
                    const work = await this.files.archive(part.work, false, signal);
                    const hidden = await this.files.archive(part.hidden, true, signal);
                    await this.judge(
                        seed,
                        join(work, 'workspace'),
                        hidden,
                        task,
                        minutes,
                        result,
                        signal
                    );
                }
            }
        } catch (error) {
            result.broken = error instanceof Error ? error.message : String(error);
        }
        await this.json('part.json', result);
        return result;
    }

    /** The files the scripts read: finished work, or a case's starting files with its answer applied. */
    private async graded(
        part: WorkerEvalGraded,
        signal?: AbortSignal
    ): Promise<string> {
        if ('work' in part)
            return join(
                await this.files.archive(part.work, false, signal),
                'workspace'
            );
        const start = await this.files.start(
            part.start,
            this.dependencies.environment,
            signal
        );
        if (part.patch) {
            const answer = await this.files.archive(part.patch, false, signal);
            await new EvalV2Patch(
                join(answer, 'workspace', 'answer.patch'),
                'The answer does not apply to the starting files'
            ).apply(start);
        }
        return start;
    }

    private async agent(
        seed: string,
        task: string,
        minutes: number,
        result: WorkerPartResult,
        signal?: AbortSignal
    ): Promise<void> {
        const workspace = new EvalWorkspace(this.root, true);
        let execution: EvalExecution | undefined;
        try {
            const directory = await workspace.createSnapshot(seed, true);
            const outbox = await this.directory();
            execution = new EvalExecution(
                this.workbench,
                directory,
                this.runtimeDependencies(outbox, signal),
                workspace.baselineDirectory,
                true
            );
            await execution.prepare();
            result.runner_version = await execution.version(
                this.dependencies.runners.resolve(this.workbench.manifest.runner)
                    .executable
            );
            signal?.throwIfAborted();
            try {
                const ending = await execution.run(task, minutes, signal);
                if (!ending.complete)
                    result.broken =
                        ending.code === 124
                            ? 'Runner timed out'
                            : 'Runner did not complete';
            } catch (error) {
                result.broken = error instanceof Error ? error.message : String(error);
            }
            result.agent_ms = execution.agentTimeMs;
            result.did_work = execution.didWork;
            result.refused_permissions = [...execution.rejectedPermissions];
            await this.records(execution.toolRecords);
            const finished = new EvalFinishedWorkspace(this.root);
            const work = await finished.capture(execution.runtime);
            const output = await this.directory();
            await new EvalV2Output(await this.directory()).capture(
                execution.runtime,
                output
            );
            const archive = await new EvalV2Archive(this.output).write(
                'work',
                work,
                output,
                finished.omitted,
                true
            );
            result.omitted = archive.omitted;
            if (!archive.kept)
                throw new Error('Finished work exceeds the archive size limit');
        } finally {
            if (execution) {
                result.ended = execution.ended;
                result.agent_ms = execution.agentTimeMs;
                result.did_work = execution.didWork;
                result.refused_permissions = [...execution.rejectedPermissions];
            }
            try {
                await execution?.cleanup();
            } finally {
                await workspace.cleanup();
            }
        }
    }

    private async judge(
        seed: string,
        finished: string,
        hidden: string,
        task: string,
        minutes: number,
        result: WorkerPartResult,
        signal?: AbortSignal
    ): Promise<void> {
        const workspace = new EvalWorkspace(this.root, true);
        let execution: EvalV2JudgeExecution | undefined;
        try {
            const directory = await new EvalV2JudgeWorkspace(workspace).create(
                seed,
                finished
            );
            const outbox = await this.directory();
            execution = new EvalV2JudgeExecution(
                this.workbench,
                directory,
                this.runtimeDependencies(outbox, signal, hidden),
                undefined,
                minutes
            );
            const session = await execution.run(task, signal);
            result.runner_version = execution.runnerVersion ?? null;
            result.refused_permissions = [...execution.refusedPermissions];
            result.agent_ms = session.timeMs;
            result.broken = session.problem ?? null;
            result.ended = execution.ended;
            const records = execution.records();
            result.did_work = records.tools.length > 0 || execution.didWork;
            await this.records(records.tools);
            if (execution.runtime) {
                result.notes = await new EvalV2JudgeEvidence(
                    join(this.output, 'evidence')
                ).capture(execution.runtime);
            }
        } finally {
            try {
                await execution?.cleanup();
            } finally {
                await workspace.cleanup();
            }
        }
    }

    private runtimeDependencies(
        outbox: string,
        signal?: AbortSignal,
        hidden?: string
    ): EvalExecutionDependencies {
        return {
            ...this.dependencies,
            environment: this.denyGithub
                ? this.withoutGithub(this.dependencies.environment)
                : this.dependencies.environment,
            runtimes: {
                resolve: (name) => {
                    const provider = this.dependencies.runtimes.resolve(name);
                    return {
                        name: provider.name,
                        placement: provider.placement,
                        prepare: async (
                            request: RuntimePrepareRequest
                        ): Promise<PreparedRuntime> => {
                            const home =
                                hidden &&
                                provider.placement === 'container' &&
                                !Object.hasOwn(
                                    this.dependencies.runners
                                        .resolve(this.workbench.manifest.runner)
                                        .credentials?.environment('') ?? {},
                                    'HOME'
                                )
                                    ? await this.directory()
                                    : undefined;
                            const temporary = await this.directory();
                            const environment = this.denyGithub
                                ? this.withoutGithub(request.environment)
                                : request.environment;
                            const combined =
                                request.signal && signal
                                    ? AbortSignal.any([request.signal, signal])
                                    : (request.signal ?? signal);
                            const runtime = await provider.prepare({
                                ...request,
                                ...(combined ? { signal: combined } : {}),
                                outcome: { directory: outbox },
                                environment: {
                                    ...environment,
                                    ...(home ? { HOME: home } : {}),
                                    TMPDIR: temporary,
                                },
                                assets: [
                                    ...request.assets,
                                    ...(hidden
                                        ? [
                                              {
                                                  path: join(
                                                      request.workspaceDirectory,
                                                      '.git'
                                                  ),
                                                  access: 'read-write' as const,
                                                  git: true,
                                              },
                                          ]
                                        : []),
                                    ...[
                                        ...(home ? [home] : []),
                                        temporary,
                                        ...(hidden ? [hidden] : []),
                                    ].map((path) => ({
                                        path,
                                        access: 'read-write' as const,
                                    })),
                                ],
                            });
                            Object.assign(runtime.environment, {
                                ...(home ? { HOME: runtime.pathFor(home) } : {}),
                                TMPDIR: runtime.pathFor(temporary),
                                ...(hidden
                                    ? {
                                          CASE: `${runtime.pathFor(hidden)}/case`,
                                          SHARED: `${runtime.pathFor(hidden)}/shared`,
                                          REPLY: `${runtime.pathFor(hidden)}/reply`,
                                          OUTPUT: `${runtime.pathFor(hidden)}/output`,
                                      }
                                    : {}),
                            });
                            return runtime;
                        },
                    };
                },
            },
        };
    }

    private withoutGithub(
        environment: Record<string, string | undefined>
    ): Record<string, string | undefined> {
        return Object.fromEntries(
            Object.entries(environment).filter(
                ([name]) => !name.startsWith('GH_') && !name.startsWith('GITHUB_')
            )
        );
    }

    private async directory(): Promise<string> {
        const directory = join(this.root, crypto.randomUUID());
        await mkdir(directory, { mode: 0o700 });
        return directory;
    }

    private async records(records: unknown[]): Promise<void> {
        const redactor = new WorkerPartRedaction(this.credentials);
        await writeFile(
            join(this.output, 'records.ndjson'),
            records.map((record) => JSON.stringify(redactor.value(record))).join('\n') +
                (records.length ? '\n' : ''),
            { mode: 0o600 }
        );
    }

    private async json(name: string, value: unknown): Promise<void> {
        const redactor = new WorkerPartRedaction(this.credentials);
        await writeFile(
            join(this.output, name),
            JSON.stringify(redactor.value(value)),
            { mode: 0o600 }
        );
    }
}
