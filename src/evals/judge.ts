import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimePrepareRequest } from '../runtimes/contracts.js';
import { withRuntime } from '../workbench/runtimes.js';
import type { EvalCase } from './core/contracts.js';
import type { EvalFiles } from './core/files.js';
import type { EvalJudgeSession, EvalJudgeSessionResult } from './core/judge.js';
import { EvalJudgeInstructions } from './core/judgeinstructions.js';
import type { EvalPackage } from './core/packages.js';
import type { EvalInspection } from './core/planner.js';
import type { EvalTree } from './core/starting.js';
import type { EvalExecutionDependencies } from './execution.js';
import { EvalHiddenFiles } from './hidden.js';
import { EvalJudgeEvidence } from './judgeevidence.js';
import { EvalJudgeExecution } from './judgeexecution.js';
import { EvalJudgeWorkspace } from './judgeworkspace.js';
import { EvalStaging } from './staging.js';
import { EvalTreeFiles } from './treefiles.js';
import { EvalWorkspace } from './workspace.js';

/** Blind disposable copies: neither script mutations nor judge mutations cross sessions. */
export class EvalJudgeHost implements EvalJudgeSession {
    private readonly evidence: EvalJudgeEvidence;

    constructor(
        private readonly source: EvalPackage,
        private readonly inspection: EvalInspection,
        private readonly runtimeName: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly files: EvalFiles,
        private readonly shared: string,
        private readonly entry: EvalCase,
        private readonly starting: EvalTree,
        private readonly finished: string,
        private readonly retained: string,
        private readonly reply = '',
        private readonly output?: string
    ) {
        this.evidence = new EvalJudgeEvidence(join(retained, 'evidence'));
    }

    async run(
        request: Parameters<EvalJudgeSession['run']>[0]
    ): Promise<EvalJudgeSessionResult> {
        const staging = new EvalStaging();
        let workspace: EvalWorkspace | undefined;
        let execution: EvalJudgeExecution | undefined;
        let result: EvalJudgeSessionResult | undefined;
        let failure: unknown;
        try {
            request.signal?.throwIfAborted();
            workspace = new EvalWorkspace(await staging.directory());
            const seed = await staging.directory();
            await new EvalTreeFiles(seed).write(this.starting);
            const work = await new EvalJudgeWorkspace(workspace).create(
                seed,
                this.finished
            );
            const hidden = await staging.directory();
            await new EvalHiddenFiles(this.files, this.shared).write(
                this.entry,
                hidden,
                this.reply,
                this.output
            );
            const home = await staging.directory();
            const temporary = await staging.directory();
            const outbox = await staging.directory();
            const workbench = withRuntime(
                await staging.materialize(this.source),
                this.runtimeName
            );
            const provider = this.dependencies.runtimes.resolve(this.runtimeName);
            execution = new EvalJudgeExecution(
                workbench,
                work,
                {
                    ...this.dependencies,
                    runtimes: {
                        resolve: () => ({
                            name: provider.name,
                            placement: provider.placement,
                            prepare: async (request: RuntimePrepareRequest) => {
                                const runtime = await provider.prepare({
                                    ...request,
                                    environment: {
                                        ...request.environment,
                                        HOME: home,
                                        TMPDIR: temporary,
                                    },
                                    outcome: { directory: outbox },
                                    assets: [
                                        ...(request.assets ?? []),
                                        ...[hidden, home, temporary].map((path) => ({
                                            path,
                                            access: 'read-write' as const,
                                        })),
                                        {
                                            path: join(work, '.git'),
                                            access: 'read-write',
                                            git: true,
                                        },
                                    ],
                                });
                                Object.assign(runtime.environment, {
                                    HOME: runtime.pathFor(home),
                                    TMPDIR: runtime.pathFor(temporary),
                                    CASE: `${runtime.pathFor(hidden)}/case`,
                                    SHARED: `${runtime.pathFor(hidden)}/shared`,
                                    REPLY: `${runtime.pathFor(hidden)}/reply`,
                                    OUTPUT: `${runtime.pathFor(hidden)}/output`,
                                });
                                return runtime;
                            },
                        }),
                    },
                },
                this.inspection
            );
            result = await execution.run(request.prompt, request.signal);
            const notes = execution.runtime
                ? await this.evidence.capture(execution.runtime)
                : [];
            await mkdir(this.retained, { recursive: true, mode: 0o700 });
            const records = join(this.retained, `${crypto.randomUUID()}.json`);
            const transcript = `${records}.transcript.json`;
            const toolOutput = `${records}.tools.json`;
            const captured = execution.records();
            await writeFile(transcript, JSON.stringify(captured.transcript), {
                mode: 0o600,
            });
            await writeFile(toolOutput, JSON.stringify(captured.tools), {
                mode: 0o600,
            });
            await writeFile(
                records,
                JSON.stringify({
                    prompt: request.prompt,
                    instructionsVersion: EvalJudgeInstructions.version,
                    session: result,
                    notes,
                }),
                {
                    mode: 0o600,
                }
            );
            result = { ...result, records, transcript, toolOutput, notes };
        } catch (error) {
            failure = error;
        } finally {
            for (const resource of [execution, workspace, staging]) {
                try {
                    await resource?.cleanup();
                } catch (error) {
                    failure ??= error;
                }
            }
        }
        // Without a result the judge never started, so nothing was spent.
        if (!result) {
            return {
                text: '',
                cost: 0,
                charge: {
                    billing:
                        this.inspection.route.authenticationMethod === 'oauth'
                            ? 'subscription'
                            : 'api',
                    cost: 0,
                    estimate: 0,
                },
                input: 0,
                output: 0,
                timeMs: 0,
                problem:
                    failure instanceof Error
                        ? failure.message
                        : String(failure ?? 'Judge session returned no result.'),
            };
        }
        if (failure) result.problem = String(failure);
        return result;
    }
}
