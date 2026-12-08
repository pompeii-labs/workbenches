import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ActiveModelCatalog } from '../models/index.js';
import { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRunner, Runner } from '../runners/runner.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { RuntimeSecretStore } from '../runtimes/secrets.js';
import type { ResolvedWorkbench } from '../types.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { runnerEnvironment } from './environment.js';
import { AuthKeys } from './keys.js';
import { LoginPlaces } from './places.js';
import { RunAuth, type RunnerAuthenticationStatus } from './run.js';

/** One runner's login in the places on this machine that share it. */
export interface LoginLine {
    runner: string;
    name: string;
    places: string[];
    state: 'signed_in' | 'signed_out' | 'not_installed' | 'unknown';
    with?: string;
}

/** A key a run could use, by provider, and where it comes from. Never its value. */
export interface KeyLine {
    provider: string;
    source: 'saved' | 'environment';
    sandbox: boolean;
}

/** Everything a run on this machine could authenticate with, without credential values. */
export interface MachineAuthStatus {
    sign_ins: LoginLine[];
    keys: KeyLine[];
}

const probeTimeout = 20_000;

/** Reports each runner's login in each login place, and every key, on this machine. */
export class MachineAuth {
    constructor(
        private readonly runners = RunnerRegistry.standard(),
        private readonly platform: NodeJS.Platform = process.platform
    ) {}

    async status(
        environment: Record<string, string | undefined>,
        home: string
    ): Promise<MachineAuthStatus> {
        const places = new LoginPlaces(home, this.platform);
        const root = places.root(environment);
        const sign_ins = (
            await Promise.all(
                this.runners
                    .list()
                    .map((runner) => this.#lines(runner, places, root, environment))
            )
        ).flat();
        return { sign_ins, keys: this.#keys(environment, home) };
    }

    async #lines(
        runner: Runner,
        places: LoginPlaces,
        root: string,
        environment: Record<string, string | undefined>
    ): Promise<LoginLine[]> {
        const byPlace = new Map<string, string[]>();
        for (const runtime of ['local', 'docker']) {
            const place = places.place(root, runner, runtime);
            byPlace.set(place, [...(byPlace.get(place) ?? []), runtime]);
        }
        const executable = Bun.which(runner.executable, {
            PATH: environment.PATH ?? '',
        });
        return Promise.all(
            [...byPlace].map(async ([place, places]) => {
                const line = { runner: runner.name, name: runner.displayName, places };
                if (!executable) return { ...line, state: 'not_installed' as const };
                const signedIn = await this.#probe(runner, place, environment);
                if (signedIn === null) return { ...line, state: 'unknown' as const };
                return signedIn
                    ? { ...line, state: 'signed_in' as const, with: signedIn }
                    : { ...line, state: 'signed_out' as const };
            })
        );
    }

    /** The runner's own listing against one place, with no key in reach. */
    async #probe(
        runner: Runner,
        place: string,
        environment: Record<string, string | undefined>
    ): Promise<string | undefined | null> {
        const scratch = await mkdtemp(join(tmpdir(), 'workbench-auth-status-'));
        const probe = runner.connection.probe;
        try {
            const child = Bun.spawn(probe.command, {
                cwd: scratch,
                // The process basics a run gets; a Mac keychain login is found by USER.
                env: {
                    ...runnerEnvironment(environment, []),
                    ...probe.statusEnvironment?.(place, scratch),
                    ...runner.credentials?.environment(place),
                },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const timer = setTimeout(() => child.kill(), probeTimeout);
            const [stdout, stderr, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
            ]).finally(() => clearTimeout(timer));
            if (code !== 0) return null;
            return probe.summary(stripVTControlCharacters(`${stdout}\n${stderr}`));
        } catch {
            return null;
        } finally {
            await rm(scratch, { recursive: true, force: true });
        }
    }

    #keys(environment: Record<string, string | undefined>, home: string): KeyLine[] {
        const saved = new Set(new AuthKeys(home).names());
        const providers = [
            ...Object.entries(ActiveModelCatalog.current().providers).map(
                ([provider, entry]) => ({
                    provider,
                    variables: entry.env,
                    sandbox: false,
                })
            ),
            ...Object.entries(RuntimeSecretStore.providers).map(
                ([provider, entry]) => ({
                    provider,
                    variables: [entry.variable],
                    sandbox: true,
                })
            ),
        ];
        return providers.flatMap(({ provider, variables, sandbox }): KeyLine[] => {
            if (variables.some((name) => environment[name]?.trim()))
                return [{ provider, source: 'environment', sandbox }];
            if (variables.some((name) => saved.has(name)))
                return [{ provider, source: 'saved', sandbox }];
            return [];
        });
    }
}

/** Owns inspection resources without requiring a task's named workspace bindings. */
export class AuthStatus {
    constructor(
        private readonly runners = RunnerRegistry.standard(),
        private readonly runtimes = RuntimeRegistry.standard()
    ) {}

    async inspect(
        workbench: ResolvedWorkbench,
        environment: Record<string, string | undefined>,
        home: string
    ): Promise<RunnerAuthenticationStatus> {
        let runner: PreparedRunner | undefined;
        let runtime: PreparedRuntime | undefined;
        let status: RunnerAuthenticationStatus | undefined;
        let operationError: unknown;
        try {
            environment = RunAuth.bindEnvironment(workbench, environment, home);
            const harness = this.runners.resolve(workbench.manifest.runner);
            runner = await harness.prepare(workbench, environment);
            runtime = await this.runtimes
                .resolve(selectedRuntime(workbench).name)
                .prepare({
                    workbench,
                    workspaceDirectory: workbench.repositoryDirectory,
                    environment,
                    runner: harness.runtimeContract(),
                    assets: [
                        { path: workbench.repositoryDirectory, access: 'read-only' },
                        { path: workbench.packageDirectory, access: 'read-only' },
                        ...runner.assets,
                    ],
                    authorizations: { hostDocker: false },
                });
            await runtime.preflight();
            status = await new RunAuth({
                workbench,
                runtime,
                runner,
                environment,
                home,
                runners: this.runners,
            }).inspect();
        } catch (error) {
            operationError = error;
        }
        const cleanup = await Promise.allSettled([
            Promise.resolve().then(() => runtime?.cleanup()),
            Promise.resolve().then(() => runner?.cleanup()),
        ]);
        if (operationError) throw operationError;
        const failure = cleanup.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
        if (!status)
            throw new Error('Authentication inspection did not produce a result');
        return status;
    }
}
