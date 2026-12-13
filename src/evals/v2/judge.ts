import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimePrepareRequest } from '../../runtimes/contracts.js';
import { PortableWorkspace } from '../../runtimes/staging/portable.js';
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
            const work = await workspace.createSnapshot(seed, true);
            for (const name of await readdir(work))
                if (name !== '.git')
                    await rm(join(work, name), { recursive: true, force: true });
            await new PortableWorkspace().copy(this.finished, work);
            await this.intent(work);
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

    /** Shows new files in the judge's diff. Ignored ones, such as installed dependencies, stay on disk only. */
    private async intent(directory: string): Promise<void> {
        const options = {
            cwd: directory,
            env: {
                PATH: process.env.PATH,
                HOME: directory,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_SYSTEM: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
            },
            stdout: 'pipe' as const,
            stderr: 'ignore' as const,
        };
        const listing = Bun.spawn(
            ['git', 'ls-files', '--others', '--exclude-standard', '-z'],
            options
        );
        const paths = new Uint8Array(await new Response(listing.stdout).arrayBuffer());
        if (await listing.exited)
            throw new Error('Cannot list finished files for judge diff.');
        if (!paths.length) return;
        const add = Bun.spawn(
            [
                'git',
                '--literal-pathspecs',
                'add',
                '--intent-to-add',
                '--pathspec-from-file=-',
                '--pathspec-file-nul',
            ],
            { ...options, stdin: paths }
        );
        if (await add.exited)
            throw new Error('Cannot expose new finished files in judge diff.');
    }
}
