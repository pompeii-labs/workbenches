import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { RuntimeCredentialFiles, RuntimeRunnerContract } from '../contracts.js';

/** Where a docker run's runner finds its credential root. */
export const credentialRoot = '/workbench-credentials';

/**
 * The runner's credential root as a docker run mounts it, how the runner is
 * pointed at it, and its files as the host reads them.
 */
export interface DockerCredentials extends RuntimeCredentialFiles {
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

    async read(path: string): Promise<string | undefined> {
        try {
            return await readFile(this.#path(path), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
    }

    async write(path: string, contents: string): Promise<void> {
        const target = this.#path(path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, contents, { mode: 0o600 });
    }

    /** A runner's own file in the place, never a path out of it. */
    #path(path: string): string {
        // Each segment starts with a letter or digit after at most one dot, so
        // `.` and `..` never match.
        if (!/^\.?[a-z0-9][a-z0-9._-]*(\/\.?[a-z0-9][a-z0-9._-]*)*$/.test(path))
            throw new Error(`Invalid credential path: ${path}`);
        return join(this.directory, path);
    }
}
