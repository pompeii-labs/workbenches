import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Runner } from '../runners/runner.js';
import {
    CREDENTIAL_ROOT_VARIABLE,
    readCredentialRoot,
} from '../runtimes/hostvariables.js';
import { nativeRuntime } from './runtime.js';

/** What a login place needs to know about a runner. */
type LoginRunner = Pick<Runner, 'credentials'> | undefined;

/**
 * Where a person's runner logins live on one machine. Workbench owns one
 * folder per person: the CLI's under its home, a worker's per member. Every
 * local and Docker run on the machine uses it, so one sign-in serves them all.
 */
export class LoginPlaces {
    constructor(
        private readonly home: string,
        private readonly platform: NodeJS.Platform = process.platform
    ) {}

    /** The CLI's login folder. A worker names each member's instead. */
    root(environment: Record<string, string | undefined>): string {
        return readCredentialRoot(environment) ?? join(this.home, 'logins');
    }

    /**
     * The folder a runner's login lives in for a runtime. A runner whose host
     * login no container can read keeps a separate one for Docker runs.
     */
    place(root: string, runner: LoginRunner, runtime: string): string {
        const separate =
            runtime === 'docker' &&
            runner?.credentials?.sharedWithContainers?.(this.platform) === false;
        // A bound environment already names the Docker place; it never nests.
        return separate && basename(root) !== 'docker' ? join(root, 'docker') : root;
    }

    /** Points a local or Docker run at its login place, creating it private. */
    bind(
        environment: Record<string, string | undefined>,
        runner: LoginRunner,
        runtime: string
    ): Record<string, string | undefined> {
        if (!nativeRuntime(runtime)) return environment;
        const place = this.place(this.root(environment), runner, runtime);
        mkdirSync(place, { recursive: true, mode: 0o700 });
        return { ...environment, [CREDENTIAL_ROOT_VARIABLE]: place };
    }
}
