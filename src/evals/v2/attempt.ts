import type { WorkbenchEvent } from '../../runs/events.js';
import { withRuntime } from '../../workbench/runtimes.js';
import { WorkbenchError } from '../core/error.js';
import { EvalV2RepositoryAccess } from '../core/v2/access.js';
import type { EvalV2Case } from '../core/v2/contracts.js';
import type { EvalV2BuiltSetup } from '../core/v2/planner.js';
import type { EvalV2Tree } from '../core/v2/starting.js';
import { EvalExecution, type EvalExecutionDependencies } from '../execution.js';
import { EvalFinishedWorkspace } from '../finished.js';
import type { EvalUsage } from '../reply.js';
import { EvalWorkspace } from '../workspace.js';
import { EvalV2Staging } from './staging.js';
import { EvalV2TreeFiles } from './treefiles.js';

export interface EvalV2StepResult {
    files: EvalV2Tree;
    finalResponse: string;
    complete: boolean;
    code: number;
    transcript: WorkbenchEvent[];
    usage: EvalUsage;
    wallTimeMs: number;
    permissionRejections: number;
    rejectedPermissions: string[];
}

/** Owns the agent half of one attempt, with no conversation or runtime reuse. */
export class EvalV2Attempt {
    constructor(
        private readonly entry: EvalV2Case,
        private readonly setup: EvalV2BuiltSetup,
        private readonly starting: EvalV2Tree,
        private readonly runtime: string,
        private readonly dependencies: EvalExecutionDependencies
    ) {}

    async run(
        signal?: AbortSignal,
        onStep?: (step: EvalV2StepResult) => Promise<void>
    ) {
        const steps: EvalV2StepResult[] = [];
        let tree = this.starting;
        const usage: EvalUsage = {
            cost: 0,
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
        };
        let wallTimeMs = 0;
        for (const step of 'steps' in this.entry ? this.entry.steps : [this.entry]) {
            signal?.throwIfAborted();
            const result = await this.step(
                tree,
                step.prompt,
                step.timeoutMinutes,
                signal
            );
            steps.push(result);
            tree = result.files;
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
            await onStep?.(result);
        }
        return { steps, usage, wallTimeMs };
    }

    private async step(
        tree: EvalV2Tree,
        prompt: string,
        timeout: number,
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
            finished = new EvalFinishedWorkspace(root);
            const seed = await staging.directory();
            await new EvalV2TreeFiles(seed).write(tree);
            const directory = await workspace.createSnapshot(seed);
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
            signal?.throwIfAborted();
            const run = await execution.run(prompt, timeout, signal);
            signal?.throwIfAborted();
            if (!run.complete && !execution.didWork)
                throw new WorkbenchError(
                    'EVAL_RUNNER_FAILED',
                    'Runner failed before doing work'
                );
            const path = await finished.capture(execution.runtime);
            await execution.cleanup();
            const files = await new EvalV2TreeFiles(path).read();
            const usage = { ...execution.usage };
            if (
                execution.configuration.authenticationMethod === 'oauth' ||
                !this.priced(execution.transcriptEvents)
            )
                usage.cost = null;
            result = {
                ...run,
                files,
                usage,
                transcript: [...execution.transcriptEvents],
                wallTimeMs: Math.round(performance.now() - start),
                permissionRejections: execution.permissionRejections,
                rejectedPermissions: [...execution.rejectedPermissions],
            };
        } catch (error) {
            failed = true;
            failure = error;
        } finally {
            for (const resource of [execution, workspace, finished, staging]) {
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
