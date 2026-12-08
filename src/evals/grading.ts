import { join } from 'node:path';
import type {
    PreparedRuntime,
    RuntimeProvider,
    RuntimeRunnerContract,
} from '../runtimes/contracts.js';
import type { ResolvedWorkbench } from '../types.js';
import { ExecutionPackage } from '../workbench/executionpackage.js';
import { WorkbenchError } from './core/error.js';

/** Prepares a check-only runtime without preparing a model or looking up runner credentials. */
export class EvalGradingRuntime {
    private readonly executionPackage = new ExecutionPackage();
    private prepared: PreparedRuntime | undefined;

    constructor(private readonly provider: Pick<RuntimeProvider, 'prepare'>) {}

    async prepare(
        workbench: ResolvedWorkbench,
        workspaceDirectory: string,
        environment: Record<string, string | undefined>,
        runner: RuntimeRunnerContract,
        baselineDirectory: string
    ): Promise<void> {
        // Agent bindings are not required by the separate, check-only environment.
        const staged = await this.executionPackage.stage({
            ...workbench,
            manifest: {
                ...workbench.manifest,
                env: Object.fromEntries(
                    Object.keys(workbench.manifest.env).map((name) => [
                        name,
                        { required: false },
                    ])
                ),
            },
        });
        this.prepared = await this.provider.prepare({
            workbench: staged,
            workspaceDirectory,
            environment,
            runner,
            assets: [
                { path: workspaceDirectory, access: 'read-write' },
                {
                    path: join(workspaceDirectory, '.git'),
                    access: 'read-write',
                    git: true,
                },
                { path: staged.packageDirectory, access: 'read-only' },
                { path: baselineDirectory, access: 'read-only' },
            ],
        });
        await this.prepared.preflight();
    }

    get runtime(): PreparedRuntime {
        if (!this.prepared)
            throw new WorkbenchError(
                'EVAL_EXECUTION_NOT_READY',
                'Prepare grading first'
            );
        return this.prepared;
    }

    async cleanup(): Promise<void> {
        try {
            await this.prepared?.cleanup();
        } finally {
            await this.executionPackage.cleanup();
        }
    }
}
