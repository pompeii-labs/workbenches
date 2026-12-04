import {
    type ModelCatalogSnapshot,
    ModelRouter,
    type ResolvedRunnerConfiguration,
} from '../models/index.js';
import type { ResolvedWorkbench } from '../types.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { WorkbenchError } from './core/error.js';
import { EvalExecution, type EvalExecutionDependencies } from './execution.js';
import { EvalWorkspace } from './workspace.js';

/** Resolves grading and comparison connections without starting a model turn. */
export class EvalRoutePreflight {
    constructor(
        private readonly dependencies: EvalExecutionDependencies,
        private readonly catalog: ModelCatalogSnapshot
    ) {}

    async resolve(
        workbench: ResolvedWorkbench,
        role: 'judge' | 'plain'
    ): Promise<ResolvedRunnerConfiguration> {
        const workspace = new EvalWorkspace();
        let execution: EvalExecution | undefined;
        try {
            execution = new EvalExecution(
                workbench,
                await workspace.create(),
                this.dependencies,
                workspace.baselineDirectory
            );
            await execution.prepare();
            return execution.configuration;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            let providers: string[];
            try {
                providers = new ModelRouter(this.catalog)
                    .routes(workbench)
                    .map((route) => route.provider);
            } catch {
                providers = workbench.manifest.model.routes?.map(
                    (route) => route.provider
                ) ?? [
                    workbench.manifest.model.id.split('/')[0] ??
                        workbench.manifest.model.id,
                ];
            }
            throw new WorkbenchError(
                role === 'judge'
                    ? 'EVAL_JUDGE_ROUTE_UNAVAILABLE'
                    : 'EVAL_PLAIN_ROUTE_UNAVAILABLE',
                `${role === 'judge' ? 'Judge' : 'Plain'} model ${workbench.manifest.model.id} needs an authenticated ${providers.join(' or ')} connection runnable by ${workbench.manifest.runner} on ${selectedRuntime(workbench).name}: ${reason}`
            );
        } finally {
            try {
                await execution?.cleanup();
            } finally {
                await workspace.cleanup();
            }
        }
    }
}
