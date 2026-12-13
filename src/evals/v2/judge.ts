import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimePrepareRequest } from '../../runtimes/contracts.js';
import { withRuntime } from '../../workbench/runtimes.js';
import type { EvalFiles } from '../core/files.js';
import type { EvalV2Case } from '../core/v2/contracts.js';
import type { EvalV2JudgeSession, EvalV2JudgeSessionResult } from '../core/v2/judge.js';
import { EvalV2JudgeInstructions } from '../core/v2/judgeinstructions.js';
import type { EvalV2Package } from '../core/v2/packages.js';
import type { EvalV2Inspection } from '../core/v2/planner.js';
import type { EvalV2Tree } from '../core/v2/starting.js';
import type { EvalExecutionDependencies } from '../execution.js';
import { EvalWorkspace } from '../workspace.js';
import { EvalV2HiddenFiles } from './hidden.js';
import { EvalV2JudgeEvidence } from './judgeevidence.js';
import { EvalV2JudgeExecution } from './judgeexecution.js';
import { EvalV2JudgeWorkspace } from './judgeworkspace.js';
import { EvalV2Staging } from './staging.js';
import { EvalV2TreeFiles } from './treefiles.js';

/** Blind disposable copies: neither script mutations nor judge mutations cross sessions. */
export class EvalV2JudgeHost implements EvalV2JudgeSession {
    private readonly evidence: EvalV2JudgeEvidence;

    constructor(
        private readonly source: EvalV2Package,
        private readonly inspection: EvalV2Inspection,
        private readonly runtimeName: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly files: EvalFiles,
        private readonly shared: string,
        private readonly entry: EvalV2Case,
        private readonly starting: EvalV2Tree,
        private readonly finished: string,
        private readonly retained: string,
        private readonly reply = '',
        private readonly output?: string
    ) {
        this.evidence = new EvalV2JudgeEvidence(join(retained, 'evidence'));
    }

    async run(
        request: Parameters<EvalV2JudgeSession['run']>[0]
    ): Promise<EvalV2JudgeSessionResult> {
        const staging = new EvalV2Staging();
        let workspace: EvalWorkspace | undefined;
        let execution: EvalV2JudgeExecution | undefined;
        let result: EvalV2JudgeSessionResult | undefined;
        let failure: unknown;
        try {
            request.signal?.throwIfAborted();
            workspace = new EvalWorkspace(await staging.directory());
            const seed = await staging.directory();
            await new EvalV2TreeFiles(seed).write(this.starting);
            const work = await new EvalV2JudgeWorkspace(workspace).create(
                seed,
                this.finished
            );
            const hidden = await staging.directory();
            await new EvalV2HiddenFiles(this.files, this.shared).write(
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
            execution = new EvalV2JudgeExecution(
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
                    instructionsVersion: EvalV2JudgeInstructions.version,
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
