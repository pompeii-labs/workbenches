import type { PreparedRuntime } from '../runtimes/contracts.js';
import { PortableWorkspace } from '../runtimes/staging/portable.js';
import type { ResolvedWorkbench } from '../types.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { EvalCommandExecution } from './command.js';
import type { EvalCase, EvalStep } from './core/contracts.js';
import type { EvalFiles } from './core/files.js';
import { EvalScripts } from './core/scripts.js';
import type { EvalExecutionDependencies } from './execution.js';
import { EvalHiddenFiles } from './hidden.js';
import { EvalStaging } from './staging.js';

/** Owns a disposable, complete grading copy in self's runtime, never a setup's. */
export class EvalGrading {
    constructor(
        private readonly self: ResolvedWorkbench,
        private readonly files: EvalFiles,
        private readonly shared: string,
        private readonly dependencies: EvalExecutionDependencies
    ) {}

    async grade(
        entry: EvalCase,
        step: EvalStep,
        finished: string,
        reply = '',
        output?: string,
        signal?: AbortSignal
    ) {
        return this.execute(
            step,
            finished,
            (hidden) =>
                new EvalHiddenFiles(this.files, this.shared).write(
                    entry,
                    hidden,
                    reply,
                    output
                ),
            signal
        );
    }

    async gradeFiles(
        step: EvalStep,
        finished: string,
        hidden: string,
        signal?: AbortSignal,
        timeouts?: number[]
    ) {
        return this.execute(
            step,
            finished,
            (target) => new PortableWorkspace().copy(hidden, target),
            signal,
            timeouts
        );
    }

    private async execute(
        step: EvalStep,
        finished: string,
        writeHidden: (directory: string) => Promise<unknown>,
        signal?: AbortSignal,
        timeouts?: number[]
    ) {
        const staging = new EvalStaging();
        let runtime: PreparedRuntime | undefined;
        let failed = false;
        try {
            const workspace = await staging.directory();
            await new PortableWorkspace().copy(finished, workspace);
            const hidden = await staging.directory();
            const home = await staging.directory();
            const temporary = await staging.directory();
            await writeHidden(hidden);
            const provider = this.dependencies.runtimes.resolve(
                selectedRuntime(this.self).name
            );
            const runner = this.dependencies.runners.resolve(this.self.manifest.runner);
            runtime = await provider.prepare({
                workbench: {
                    ...this.self,
                    manifest: {
                        ...this.self.manifest,
                        env: Object.fromEntries(
                            Object.keys(this.self.manifest.env).map((name) => [
                                name,
                                { required: false },
                            ])
                        ),
                    },
                },
                workspaceDirectory: workspace,
                environment: {
                    ...(this.dependencies.gradingEnvironment ??
                        this.dependencies.environment),
                    HOME: home,
                    TMPDIR: temporary,
                },
                runner: runner.runtimeContract(),
                assets: [
                    { path: workspace, access: 'read-write' },
                    { path: hidden, access: 'read-write' },
                    { path: home, access: 'read-write' },
                    { path: temporary, access: 'read-write' },
                    { path: this.self.packageDirectory, access: 'read-only' },
                ],
                ...(signal ? { signal } : {}),
            });
            await runtime.preflight();
            return await new EvalScripts(
                new EvalCommandExecution(
                    runtime,
                    runtime.pathFor(hidden),
                    provider.placement === 'host',
                    signal,
                    { HOME: runtime.pathFor(home), TMPDIR: runtime.pathFor(temporary) },
                    this.dependencies.onCommandProcess
                )
            ).grade(step.checks, step.timeoutMinutes, timeouts);
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            let failure: unknown;
            for (const resource of [runtime, staging]) {
                try {
                    await resource?.cleanup();
                } catch (error) {
                    failure ??= error;
                }
            }
            await Promise.resolve().then(() => {
                if (!failed && failure) throw failure;
            });
        }
    }
}
