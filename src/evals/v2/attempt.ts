import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerToolRecord } from '../../runners/session.js';
import type { WorkbenchEvent } from '../../runs/events.js';
import { withRuntime } from '../../workbench/runtimes.js';
import { WorkbenchError } from '../core/error.js';
import { EvalV2RepositoryAccess } from '../core/v2/access.js';
import type { EvalV2Case } from '../core/v2/contracts.js';
import type { EvalV2BuiltSetup } from '../core/v2/planner.js';
import type { EvalV2Charge } from '../core/v2/resulttypes.js';
import type { EvalV2Tree } from '../core/v2/starting.js';
import { EvalExecution, type EvalExecutionDependencies } from '../execution.js';
import { EvalFinishedWorkspace } from '../finished.js';
import type { EvalUsage } from '../reply.js';
import { EvalStore } from '../store.js';
import { EvalWorkspace } from '../workspace.js';
import { EvalV2Archive, type EvalV2ArchiveRecord } from './archive.js';
import { EvalV2Output } from './output.js';
import { EvalV2Staging } from './staging.js';
import { EvalV2TreeFiles } from './treefiles.js';

export interface EvalV2StepResult {
    files: string;
    /** Links that pointed outside the workspace, missing from every later copy. */
    omitted: string[];
    output: string;
    archive?: EvalV2ArchiveRecord;
    toolRecords: RunnerToolRecord[];
    finalResponse: string;
    complete: boolean;
    code: number;
    transcript: WorkbenchEvent[];
    usage: EvalUsage;
    charge: EvalV2Charge;
    wallTimeMs: number;
    permissionRejections: number;
    rejectedPermissions: string[];
}

/** Owns the agent half of one attempt, with no conversation or runtime reuse. */
export class EvalV2Attempt {
    private worked = false;
    private version: string | undefined;
    private broken: EvalV2StepResult | undefined;

    get unfinished(): EvalV2StepResult | undefined {
        return this.broken;
    }

    get runnerVersion(): string | undefined {
        return this.version;
    }

    get didWork(): boolean {
        return this.worked;
    }
    constructor(
        private readonly entry: EvalV2Case,
        private readonly setup: EvalV2BuiltSetup,
        private readonly starting: EvalV2Tree,
        private readonly runtime: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly retention: { evalId: string; attempt: string } = {
            evalId: new EvalStore(dependencies.home).createId(),
            attempt: crypto.randomUUID(),
        }
    ) {
        if (
            !/^eval_[a-f0-9-]+$/.test(retention.evalId) ||
            !/^[A-Za-z0-9._-]+$/.test(retention.attempt)
        )
            throw new WorkbenchError(
                'EVAL_ID_INVALID',
                'Invalid eval archive identity'
            );
    }

    async run(
        signal?: AbortSignal,
        onStep?: (step: EvalV2StepResult) => Promise<void>,
        charged?: (charge: EvalV2Charge) => void
    ) {
        const steps: EvalV2StepResult[] = [];
        let tree: EvalV2Tree | string = this.starting;
        const staging = new EvalV2Staging();
        let failed = false;
        const usage: EvalUsage = {
            cost: 0,
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
        };
        let wallTimeMs = 0;
        try {
            let failure: unknown;
            try {
                for (const step of 'steps' in this.entry
                    ? this.entry.steps
                    : [this.entry]) {
                    signal?.throwIfAborted();
                    const result = await this.step(
                        tree,
                        step.prompt,
                        step.timeoutMinutes,
                        await staging.directory(),
                        signal
                    );
                    steps.push(result);
                    charged?.(result.charge);
                    tree = result.files;
                    result.archive = await new EvalV2Archive(
                        join(
                            this.dependencies.home,
                            'evals',
                            this.retention.evalId,
                            'archives'
                        )
                    ).write(
                        `${this.retention.attempt}-${steps.length}`,
                        result.files,
                        result.output,
                        result.omitted
                    );
                    usage.cost =
                        usage.cost === null || result.usage.cost === null
                            ? null
                            : usage.cost + result.usage.cost;
                    for (const key of [
                        'input',
                        'output',
                        'cache_read',
                        'cache_write',
                        'reasoning',
                    ] as const)
                        usage[key] += result.usage[key];
                    wallTimeMs += result.wallTimeMs;
                }
            } catch (error) {
                failure = error;
                if (this.broken) charged?.(this.broken.charge);
            }
            for (const step of steps) await onStep?.(step);
            if (failure) throw failure;
            return { steps, usage, wallTimeMs };
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            await staging.cleanup().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }

    private async step(
        tree: EvalV2Tree | string,
        prompt: string,
        timeout: number,
        handoff: string,
        signal?: AbortSignal
    ): Promise<EvalV2StepResult> {
        const staging = new EvalV2Staging();
        let workspace: EvalWorkspace | undefined;
        let finished: EvalFinishedWorkspace | undefined;
        let execution: EvalExecution | undefined;
        let failed = false;
        let failure: unknown;
        let result: EvalV2StepResult | undefined;
        const start = performance.now();
        try {
            const root = await staging.directory();
            workspace = new EvalWorkspace(root);
            finished = new EvalFinishedWorkspace(handoff);
            const seed = typeof tree === 'string' ? tree : await staging.directory();
            if (typeof tree !== 'string') await new EvalV2TreeFiles(seed).write(tree);
            const directory = await workspace.createSnapshot(
                seed,
                typeof tree !== 'string'
            );
            const outbox = await staging.directory();
            const workbench = withRuntime(
                await staging.materialize(this.setup.package),
                this.runtime
            );
            const access = new EvalV2RepositoryAccess([this.entry]);
            access.check(this.setup);
            const environment = access.environment(this.dependencies.environment);
            execution = new EvalExecution(
                workbench,
                directory,
                {
                    ...this.dependencies,
                    environment,
                    runtimes: {
                        resolve: (name) => {
                            const provider = this.dependencies.runtimes.resolve(name);
                            return {
                                name: provider.name,
                                placement: provider.placement,
                                prepare: (request) => {
                                    signal?.throwIfAborted();
                                    return provider.prepare({
                                        ...request,
                                        outcome: { directory: outbox },
                                        ...(signal ? { signal } : {}),
                                    });
                                },
                            };
                        },
                    },
                },
                workspace.baselineDirectory
            );
            await execution.prepare();
            this.assertPin(execution);
            const version = await execution.version(
                this.dependencies.runners.resolve(workbench.manifest.runner).executable
            );
            if (
                (this.version && this.version !== version) ||
                (this.setup.record.runnerVersion &&
                    this.setup.record.runnerVersion !== version)
            )
                throw new WorkbenchError(
                    'EVAL_PIN_CHANGED',
                    'Runner version changed during the attempt'
                );
            this.version = version;
            this.setup.record.runnerVersion ??= version;
            signal?.throwIfAborted();
            const run = await execution.run(prompt, timeout, signal);
            signal?.throwIfAborted();
            if (!run.complete && !execution.didWork)
                throw new WorkbenchError(
                    'EVAL_RUNNER_FAILED',
                    'Runner failed before doing work'
                );
            const path = await finished.capture(execution.runtime);
            const output = join(handoff, 'output');
            await mkdir(output);
            await new EvalV2Output(await staging.directory()).capture(
                execution.runtime,
                output
            );
            await execution.cleanup();
            const usage = { ...execution.usage };
            if (!this.priced(execution.transcriptEvents)) usage.cost = null;
            const subscription =
                execution.configuration.authenticationMethod === 'oauth';
            result = {
                ...run,
                files: path,
                omitted: finished.omitted,
                output,
                toolRecords: [...execution.toolRecords],
                usage,
                charge: {
                    billing: subscription ? 'subscription' : 'api',
                    cost: subscription ? 0 : usage.cost,
                    estimate: usage.cost,
                },
                transcript: [...execution.transcriptEvents],
                wallTimeMs: Math.round(performance.now() - start),
                permissionRejections: execution.permissionRejections,
                rejectedPermissions: [...execution.rejectedPermissions],
            };
        } catch (error) {
            failed = true;
            failure = error;
        } finally {
            this.worked ||= execution?.didWork ?? false;
            if (failed && execution?.didWork) {
                const usage = { ...execution.usage };
                if (!this.priced(execution.transcriptEvents)) usage.cost = null;
                const subscription =
                    execution.configuration.authenticationMethod === 'oauth';
                this.broken = {
                    files: '',
                    output: '',
                    omitted: [],
                    toolRecords: [...execution.toolRecords],
                    finalResponse: '',
                    complete: false,
                    code: 1,
                    transcript: [...execution.transcriptEvents],
                    usage,
                    charge: {
                        billing: subscription ? 'subscription' : 'api',
                        cost: subscription ? 0 : usage.cost,
                        estimate: usage.cost,
                    },
                    wallTimeMs: Math.round(performance.now() - start),
                    permissionRejections: execution.permissionRejections,
                    rejectedPermissions: [...execution.rejectedPermissions],
                };
            }
            for (const resource of [execution, workspace, staging]) {
                try {
                    await resource?.cleanup();
                } catch (error) {
                    if (!failed) failure = error;
                    failed = true;
                }
            }
        }
        if (failed) throw failure;
        if (!result)
            throw new WorkbenchError('EVAL_RUNNER_FAILED', 'Attempt returned no step');
        result.wallTimeMs = Math.round(performance.now() - start);
        return result;
    }

    private priced(events: WorkbenchEvent[]): boolean {
        return events.some(({ type, data }) => {
            if (
                type !== 'usage.updated' ||
                typeof data !== 'object' ||
                !data ||
                !('cost_usd' in data)
            )
                return false;
            const cost = data.cost_usd;
            return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
        });
    }

    private assertPin(execution: EvalExecution): void {
        const expected = this.setup.record;
        const actual = execution.configuration;
        if (
            actual.provider !== expected.route.provider ||
            actual.nativeProvider !== expected.route.nativeProvider ||
            actual.nativeModel !== expected.route.nativeModel ||
            actual.authenticationMethod !== expected.route.authenticationMethod ||
            (expected.image &&
                execution.runtime.preparation?.immutableReference !== expected.image)
        )
            throw new WorkbenchError(
                'EVAL_PIN_CHANGED',
                'Setup image or route changed during this evaluation'
            );
    }
}
