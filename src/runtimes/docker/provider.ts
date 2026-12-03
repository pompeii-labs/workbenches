import { workbenchVariableNames } from '../../auth/environment.js';
import { HostOutcomeCapture } from '../../outcomes/index.js';
import { RequirementsPreflight } from '../../workbench/requirements.js';
import { requirementsOf, selectedRuntime } from '../../workbench/runtimes.js';
import type {
    PreparedRuntime,
    RuntimePrepareRequest,
    RuntimeProvider,
} from '../contracts.js';
import { RuntimeError } from '../error.js';
import { readCredentialRoot } from '../hostvariables.js';
import { DockerClient } from './client.js';
import type { DockerRuntimeDependencies } from './contracts.js';
import { DockerCredentialMount, type DockerCredentials } from './credentials.js';
import { DockerImageManager } from './images.js';
import { DockerMountPlan } from './mounts.js';
import { DockerRuntime } from './runtime.js';

export class DockerRuntimeProvider implements RuntimeProvider {
    readonly name = 'docker';
    readonly placement = 'container' as const;
    private readonly findExecutable: (name: string) => string | null;

    private readonly requirements: RequirementsPreflight;

    constructor(private readonly dependencies: DockerRuntimeDependencies) {
        this.findExecutable = dependencies.findExecutable ?? Bun.which;
        this.requirements = new RequirementsPreflight(dependencies.host);
    }

    async prepare(request: RuntimePrepareRequest): Promise<PreparedRuntime> {
        const executable = this.findExecutable('docker');
        if (!executable) {
            throw new RuntimeError(
                this.name,
                'prepare',
                'Docker CLI is unavailable on the host'
            );
        }
        const runtime = selectedRuntime(request.workbench);
        if (!runtime.image) {
            throw new RuntimeError(
                this.name,
                'prepare',
                'Docker runtime requires an image or local image build'
            );
        }
        try {
            this.requirements.check(request.workbench);
        } catch (error) {
            throw RuntimeError.from(this.name, 'prepare', error);
        }
        const needsHostDocker =
            (request.purpose ?? 'run') === 'run' &&
            runtime.docker?.engine !== undefined;
        if (needsHostDocker && !request.authorizations?.hostDocker) {
            throw new RuntimeError(
                this.name,
                'bind',
                'Host Docker engine access requires explicit --allow-host-docker authorization'
            );
        }

        const client = new DockerClient(
            executable,
            this.dependencies,
            workbenchVariableNames(request.workbench),
            request.environment,
            request.signal
        );
        await client.require(
            [executable, 'version', '--format', '{{.Server.Version}}'],
            'Docker daemon is unavailable'
        );
        // cpu and memory become container limits for the run, never for an
        // image build, so only a run checks that the daemon can satisfy them.
        // A GPU reaches the run's containers only through the NVIDIA runtime.
        const requirements = requirementsOf(request.workbench.manifest);
        const limited =
            requirements.cpu !== undefined || requirements.memory_gb !== undefined;
        if (request.purpose !== 'build' && (limited || requirements.gpu)) {
            try {
                if (limited)
                    this.requirements.checkDaemon(
                        request.workbench,
                        await client.daemonCapacity()
                    );
                if (requirements.gpu)
                    this.requirements.checkDaemonRuntimes(
                        request.workbench,
                        await client.daemonRuntimes()
                    );
            } catch (error) {
                throw RuntimeError.from(this.name, 'prepare', error);
            }
        }
        const hostSocket = needsHostDocker
            ? await client.resolveHostSocket()
            : undefined;
        const image = await new DockerImageManager(client).prepare(request);
        let outcome: HostOutcomeCapture | undefined;
        try {
            const credentials =
                request.purpose === 'build' ? undefined : this.credentials(request);
            const mounts = new DockerMountPlan(request, hostSocket);
            await mounts.verify();
            outcome = request.outcome
                ? await HostOutcomeCapture.create(request)
                : undefined;
            return new DockerRuntime({
                request,
                client,
                ...(hostSocket ? { hostSocket } : {}),
                mounts,
                ...(credentials ? { credentials } : {}),
                preparation: image.preparation,
                ...(outcome ? { outcome } : {}),
                requirements: this.requirements,
                cleanupPreparation: () => image.cleanup(),
            });
        } catch (error) {
            await Promise.all([
                image.cleanup(),
                ...(outcome ? [outcome.cleanup()] : []),
            ]);
            throw error;
        }
    }

    /** The person's login place on this machine, mounted as the runner's credential root. */
    private credentials(request: RuntimePrepareRequest): DockerCredentials | undefined {
        const root = readCredentialRoot(request.environment);
        return root && request.runner
            ? new DockerCredentialMount(root, request.runner)
            : undefined;
    }
}
