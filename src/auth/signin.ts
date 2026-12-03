import { ActiveModelCatalog } from '../models/index.js';
import type { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRunner } from '../runners/runner.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type { RuntimeRegistry } from '../runtimes/registry.js';
import type { ResolvedWorkbench } from '../types.js';
import { withRuntime } from '../workbench/runtimes.js';
import type { NativeSignIn } from './contracts.js';
import { AuthenticationRequiredError } from './error.js';
import { LoginPlaces } from './places.js';
import { RunAuth } from './run.js';
import { assertNativeRuntime } from './runtime.js';

/** Prepares the same runner login ahead of a task, then releases every resource. */
export class AuthSignIn {
    constructor(
        private readonly runners: RunnerRegistry,
        private readonly runtimes: RuntimeRegistry
    ) {}

    async run(options: {
        runner: string;
        runtime: string;
        workbench?: ResolvedWorkbench;
        directory: string;
        environment: Record<string, string | undefined>;
        home: string;
        drive(signIn: NativeSignIn): Promise<void>;
    }): Promise<void> {
        assertNativeRuntime(options.runtime);
        if (options.runtime !== 'local' && options.runtime !== 'docker')
            throw new Error('Sign-in runtime must be local or docker');
        const harness = this.runners.resolve(options.runner);
        // Where Docker runs share the local login, signing in locally signs them in too.
        const places = new LoginPlaces(options.home);
        const root = places.root(options.environment);
        const shared =
            options.runtime === 'docker' &&
            !options.workbench &&
            places.place(root, harness, 'docker') ===
                places.place(root, harness, 'local');
        options = { ...options, runtime: shared ? 'local' : options.runtime };
        const environment = places.bind(
            { ...options.environment },
            harness,
            options.runtime
        );
        const catalog = ActiveModelCatalog.current();
        for (const provider of Object.values(catalog.providers))
            for (const name of provider.env) delete environment[name];
        if (!harness.signIn)
            throw new Error(
                harness.connection.manualSignIn ??
                    `${harness.displayName} has no command-line sign-in`
            );
        if (options.runtime === 'docker' && !options.workbench)
            throw new Error(
                `${harness.displayName} keeps a separate Docker login on this machine. Pass --workbench <alias> for its image, or sign in when a Docker run asks`
            );
        if (options.workbench && options.workbench.manifest.runner !== options.runner)
            throw new Error('Workbench runner does not match the sign-in runner');
        const workbench = withRuntime(
            options.workbench ?? {
                manifestPath: '',
                packageDirectory: options.directory,
                repositoryDirectory: options.directory,
                instructionsPath: '',
                skills: [],
                manifest: {
                    spec: 1,
                    name: 'signin',
                    version: '0.0.0',
                    runner: options.runner,
                    model: {
                        // Runtime preparation needs a catalog model; sign-in never launches it.
                        id: Object.keys(catalog.models)[0] ?? '',
                    },
                    instructions: '',
                    skills: [],
                    tools: [],
                    mcps: [],
                    env: {},
                    runtimes: { local: {} },
                },
            },
            options.runtime
        );
        let prepared: PreparedRunner | undefined;
        let runtime: PreparedRuntime | undefined;
        let signIn: NativeSignIn | undefined;
        let failure: unknown;
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 30 * 60_000);
        const stop = () => abort.abort();
        process.once('SIGINT', stop);
        try {
            if (options.workbench)
                prepared = await harness.prepare(workbench, environment);
            runtime = await this.runtimes.resolve(options.runtime).prepare({
                workbench,
                workspaceDirectory: options.directory,
                environment,
                runner: harness.runtimeContract(),
                assets: [
                    { path: options.directory, access: 'read-write' },
                    { path: workbench.packageDirectory, access: 'read-only' },
                    ...(prepared?.assets ?? []),
                ],
                purpose: 'run',
            });
            await runtime.preflight();
            signIn = prepared
                ? await new RunAuth({
                      workbench,
                      runner: prepared,
                      runtime,
                      environment,
                      runners: this.runners,
                  }).signIn(abort.signal)
                : await harness.signIn({
                      runtime,
                      runner: prepared ?? {
                          native: (runtime, command) => ({
                              command,
                              cwd: runtime.workspaceDirectory,
                              env: { ...runtime.environment },
                          }),
                      },
                      nativeProvider: '',
                      signal: abort.signal,
                  });
            await Promise.race([
                options.drive(signIn).then(() => signIn?.done),
                new Promise<never>((_, reject) =>
                    abort.signal.addEventListener(
                        'abort',
                        () =>
                            reject(
                                new AuthenticationRequiredError(
                                    'Sign-in not completed.'
                                )
                            ),
                        { once: true }
                    )
                ),
            ]);
        } catch (error) {
            failure = error;
        } finally {
            clearTimeout(timer);
            process.off('SIGINT', stop);
            signIn?.cancel();
            const cleanup = await Promise.allSettled([
                Promise.resolve().then(() => runtime?.cleanup()),
                Promise.resolve().then(() => prepared?.cleanup()),
            ]);
            const cleanupFailure = cleanup.find(
                (result) => result.status === 'rejected'
            );
            if (!failure && cleanupFailure?.status === 'rejected')
                failure = cleanupFailure.reason;
        }
        if (failure) throw failure;
    }
}
