import type { RuntimeRunnerContract } from '../contracts.js';

/** Where a docker run's runner finds its credential root. */
export const credentialRoot = '/workbench-credentials';

/** The runner's credential root as a docker run mounts it, and how the runner is pointed at it. */
export interface DockerCredentials {
    mountArguments(): string[];
    environment(): Record<string, string | undefined>;
}

/**
 * The person's login place on this machine, mounted read-write as the
 * credential root: the CLI's own, or on a worker the starting member's. The
 * run reads and renews the same login their local runs do. Containers run as
 * the host user, so the place needs no ownership change.
 */
export class DockerCredentialMount implements DockerCredentials {
    constructor(
        private readonly directory: string,
        /** How the runner finds its credentials once the directory is mounted. */
        private readonly contract: RuntimeRunnerContract
    ) {}

    mountArguments(): string[] {
        return [
            '--mount',
            `type=bind,source=${this.directory},target=${credentialRoot}`,
        ];
    }

    environment(): Record<string, string | undefined> {
        return this.contract.credentialEnvironment?.(credentialRoot) ?? {};
    }
}
