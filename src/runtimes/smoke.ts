import { RunnerCredentialStore } from '../connections/credentials.js';
import {
    ConnectionInspector,
    type RunnerAuthenticationStatus,
} from '../connections/inspector.js';
import { ConnectionStore } from '../connections/store.js';
import { RunnerRegistry } from '../runners/registry.js';
import { RunStore } from '../runs/store.js';
import type { ResolvedWorkbench, WorkbenchWorkspaceBinding } from '../types.js';
import type { PreflightResult } from '../workbench/preflight.js';
import {
    isRemoteRuntime,
    selectedRuntime,
    withRuntime,
} from '../workbench/runtimes.js';
import { WorkbenchWorkspaces } from '../workbench/workspaces.js';
import type { PreparedRuntime, RuntimePreparation } from './contracts.js';
import { RuntimeRegistry } from './registry.js';

export interface WorkbenchSmokeResult extends PreflightResult {
    authentication: RunnerAuthenticationStatus;
}

export interface RuntimeSmokeOptions {
    /** Observes checked infrastructure without starting a runner session. */
    onPrepared?: (preparation: RuntimePreparation | undefined) => void;
    signal?: AbortSignal;
    run?: { id: string; scope: string };
    workbench: ResolvedWorkbench;
    workspaceDirectory?: string;
    environment?: Record<string, string | undefined>;
    workspaces?: WorkbenchWorkspaceBinding[];
    allowHostDocker?: boolean;
    /** Runtime to prepare. Defaults to the first declared runtime. */
    runtime?: string;
    /** Accept a GPU requirement on the local runtime when discovery found no GPU. */
    allowUncheckedGpu?: boolean;
    registry?: RuntimeRegistry;
    reference?: string;
    home?: string;
    connection?: string;
}

export class RuntimeSmoke {
    private readonly workspaceBindings = new WorkbenchWorkspaces();

    constructor(private readonly options: RuntimeSmokeOptions) {}

    async check(): Promise<WorkbenchSmokeResult> {
        this.options.signal?.throwIfAborted();
        const environment = this.options.environment ?? process.env;
        const workbench = withRuntime(this.options.workbench, this.options.runtime);
        const selected = selectedRuntime(workbench);
        const workspaceDirectory =
            this.options.workspaceDirectory ?? workbench.repositoryDirectory;
        const workspaces = this.options.workspaces ?? [];
        await this.workspaceBindings.validate(workbench, workspaces);
        const registry = this.options.registry ?? RuntimeRegistry.standard();
        await registry.requirements.verify(workbench, {
            ...(this.options.allowUncheckedGpu ? { allowUncheckedGpu: true } : {}),
        });
        if (this.options.allowHostDocker && !selected.docker?.engine) {
            throw new Error(
                'Host Docker authorization was supplied to a Workbench that does not declare docker.engine'
            );
        }
        const runners = RunnerRegistry.standard();
        const harness = runners.resolve(workbench.manifest.runner);
        const contract = harness.runtimeContract();
        const runner = await harness.prepare(workbench, environment);
        let runtime: PreparedRuntime | undefined;
        let result: WorkbenchSmokeResult | undefined;
        let operationError: unknown;
        try {
            runtime = await registry.resolve(selected.name).prepare({
                ...(this.options.signal ? { signal: this.options.signal } : {}),
                workbench,
                workspaceDirectory,
                environment,
                runner: contract,
                assets: [
                    { path: workspaceDirectory, access: 'read-write' },
                    {
                        path: workbench.packageDirectory,
                        access: 'read-only',
                    },
                    ...workspaces.map((workspace) => ({
                        path: workspace.path,
                        access: workspace.access,
                        workspace: workspace.name,
                    })),
                    ...runner.assets,
                ],
                authorizations: {
                    hostDocker: this.options.allowHostDocker ?? false,
                },
                allowUncheckedGpu: this.options.allowUncheckedGpu ?? false,
                ...(isRemoteRuntime(selected.name) &&
                this.options.home &&
                contract.credentialEnvironment
                    ? {
                          credentials: await new RunnerCredentialStore(
                              this.options.home
                          ).prepare(selected.name, workbench.manifest.runner),
                      }
                    : {}),
                ...(this.options.home
                    ? {
                          run: this.options.run ?? {
                              id: RunStore.createId(),
                              scope: RunStore.scope(this.options.home),
                          },
                      }
                    : {}),
            });
            this.options.signal?.throwIfAborted();
            const preflight = await runtime.preflight();
            this.options.onPrepared?.(runtime.preparation);
            const authentication = await new ConnectionInspector({
                workbench,
                runtime,
                runner,
                ...(this.options.reference
                    ? { reference: this.options.reference }
                    : {}),
                ...(this.options.home
                    ? { store: new ConnectionStore(this.options.home) }
                    : {}),
                runners,
            }).inspect({
                ...(this.options.connection ? { discoverConnections: true } : {}),
                ...(this.options.connection
                    ? { connection: this.options.connection }
                    : {}),
            });
            result = { ...preflight, authentication };
        } catch (error) {
            operationError = error;
        }
        const cleanup = await Promise.allSettled([
            runtime?.cleanup(),
            runner.cleanup(),
        ]);
        if (operationError) throw operationError;
        const cleanupFailure = cleanup.find(
            (entry): entry is PromiseRejectedResult => entry.status === 'rejected'
        );
        if (cleanupFailure) throw cleanupFailure.reason;
        if (!result) throw new Error('Workbench smoke did not produce a result');
        return result;
    }
}
