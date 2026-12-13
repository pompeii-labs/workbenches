import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PreparedRuntime } from '../../runtimes/contracts.js';
import { PortableWorkspace } from '../../runtimes/staging/portable.js';
import type { ResolvedWorkbench } from '../../types.js';
import { selectedRuntime } from '../../workbench/runtimes.js';
import type { EvalFiles } from '../core/files.js';
import type { EvalV2Case, EvalV2Step } from '../core/v2/contracts.js';
import { EvalV2Hidden } from '../core/v2/hidden.js';
import { EvalV2Scripts } from '../core/v2/scripts.js';
import type { EvalExecutionDependencies } from '../execution.js';
import { EvalV2CommandExecution } from './command.js';
import { EvalV2Staging } from './staging.js';

/** Owns a disposable, complete grading copy in self's runtime, never a setup's. */
export class EvalV2Grading {
    constructor(
        private readonly self: ResolvedWorkbench,
        private readonly files: EvalFiles,
        private readonly shared: string,
        private readonly dependencies: EvalExecutionDependencies
    ) {}

    async grade(
        entry: EvalV2Case,
        step: EvalV2Step,
        finished: string,
        reply = '',
        output?: string,
        signal?: AbortSignal
    ) {
        const staging = new EvalV2Staging();
        let runtime: PreparedRuntime | undefined;
        let failed = false;
        try {
            const workspace = await staging.directory();
            await new PortableWorkspace().copy(finished, workspace);
            const hidden = await staging.directory();
            const home = await staging.directory();
            const temporary = await staging.directory();
            for (const [path, file] of await new EvalV2Hidden(
                this.files,
                this.shared
            ).bundle(entry)) {
                const target = join(hidden, path);
                if (file.directory) await mkdir(target, { recursive: true });
                else {
                    await mkdir(dirname(target), { recursive: true });
                    await writeFile(target, file.bytes, { mode: file.mode });
                }
            }
            await writeFile(join(hidden, 'reply'), reply);
            if (output)
                await new PortableWorkspace().copy(output, join(hidden, 'output'));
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
            return await new EvalV2Scripts(
                new EvalV2CommandExecution(
                    runtime,
                    runtime.pathFor(hidden),
                    provider.placement === 'host',
                    signal,
                    { HOME: runtime.pathFor(home), TMPDIR: runtime.pathFor(temporary) }
                )
            ).grade(step.checks, step.timeoutMinutes);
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
