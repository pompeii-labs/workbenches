import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RunEvents } from '../../src/runs/events.js';
import { ExecutionPreparation } from '../../src/runs/preparation.js';
import { WorkerRunEnvironment } from '../../src/workers/environment.js';
import { WorkerHome } from '../../src/workers/home.js';
import { WorkerPartExecution } from '../../src/workers/partexecution.js';
import { WorkerPartFiles } from '../../src/workers/partfiles.js';
import { PartFixture } from './partfixture.js';

for (const name of ['opencode', 'pi', 'claude-code']) {
    for (const placement of ['host', 'container'] as const) {
        for (const kind of ['agent', 'judge'] as const) {
            test(`${kind} gives ${name} the member sign-in environment of an ordinary ${placement} run`, async () => {
                const f = await PartFixture.create();
                const host = await f.executor();
                const runner = f.runners.resolve(name);
                const home = new WorkerHome(f.cli.home);
                await home.ensure();
                const member = home.memberDirectory('fixture-member');
                const memberRoot = WorkerRunEnvironment.credentialRoot(member);
                const credentialRoot =
                    placement === 'host'
                        ? memberRoot
                        : join(f.cli.root, 'mounted-credentials');
                await mkdir(credentialRoot, { recursive: true });
                const base = f.dependencies();
                const bin = join(f.cli.root, 'auth-bin');
                await mkdir(bin);
                for (const [executable, version] of [
                    ['claude', '2.1.0'],
                    ['opencode', '1.17.18'],
                ] as const)
                    await writeFile(
                        join(bin, executable),
                        `#!/bin/sh\necho ${version}\n`,
                        { mode: 0o700 }
                    );
                base.environment.PATH = `${bin}:${base.environment.PATH}`;
                const provider = base.runtimes.resolve('local');
                const originalPrepare = f.runners
                    .resolve(f.cli.runner)
                    .prepare.bind(f.runners.resolve(f.cli.runner));
                runner.prepare = originalPrepare;
                const workbench = {
                    ...host.workbench,
                    manifest: { ...host.workbench.manifest, runner: name },
                };
                const environment = {
                    ...(await new WorkerRunEnvironment(
                        home,
                        f.runners,
                        base.environment,
                        undefined,
                        { unlock: async () => {} }
                    ).build(
                        {
                            run_id: 'fixture',
                            runtime: placement === 'host' ? 'local' : 'docker',
                            member_id: 'fixture-member',
                            image_pull: null,
                            repository: {},
                        },
                        name
                    )),
                    // The organization key the run start carries, never the machine's own.
                    OPENAI_API_KEY: base.environment.OPENAI_API_KEY,
                    OPENROUTER_API_KEY: 'fixture-placeholder-not-a-key',
                };
                const dependencies = {
                    ...base,
                    environment,
                    runtimes: {
                        resolve: () => ({
                            name: placement === 'host' ? 'local' : 'docker',
                            placement,
                            async prepare(
                                request: Parameters<typeof provider.prepare>[0]
                            ) {
                                const runtime = await provider.prepare(request);
                                // Model the mounted credential environment applied by Docker.
                                if (placement === 'container')
                                    Object.assign(
                                        runtime.environment,
                                        runner.credentials?.environment(credentialRoot)
                                    );
                                return runtime;
                            },
                        }),
                    },
                };
                const variables = [
                    'HOME',
                    'XDG_CONFIG_HOME',
                    'XDG_DATA_HOME',
                    'XDG_STATE_HOME',
                    ...Object.keys(
                        runner.credentials?.environment(credentialRoot) ?? {}
                    ),
                ];
                const ordinary = new ExecutionPreparation(
                    {
                        workbench,
                        workspaceDirectory: host.root,
                        home: f.cli.home,
                        mode: 'session',
                        captureOutcomes: false,
                        events: new RunEvents({ runId: 'wb_fixture', runner: name }),
                    },
                    dependencies
                );
                try {
                    const prepared = await ordinary.prepare();
                    const expected = Object.fromEntries(
                        variables.map((key) => [key, prepared.runtime.environment[key]])
                    );
                    // All markers are synthetic files, never a real credential store.
                    const marker =
                        name === 'opencode'
                            ? join(credentialRoot, 'opencode/auth.json')
                            : name === 'pi'
                              ? join(credentialRoot, 'auth.json')
                              : join(credentialRoot, 'claude-code/settings.json');
                    await mkdir(join(marker, '..'), { recursive: true });
                    await writeFile(marker, 'placeholder-member-sign-in');
                    const keychainMarker = join(member, '.claude/fixture-keychain');
                    await mkdir(join(keychainMarker, '..'), { recursive: true });
                    await writeFile(keychainMarker, 'placeholder-member-keychain');
                    f.action = async (runtime) => {
                        for (const key of variables)
                            if (
                                !(
                                    kind === 'judge' &&
                                    placement === 'container' &&
                                    key === 'HOME'
                                )
                            )
                                expect(runtime.environment[key]).toBe(expected[key]);
                        const root =
                            name === 'opencode'
                                ? runtime.environment.XDG_DATA_HOME
                                : runtime.environment.WORKBENCH_CREDENTIALS_DIR;
                        // A key route keeps the login place out, as an ordinary run does.
                        expect(Boolean(root)).toBe(
                            Boolean(
                                name === 'opencode'
                                    ? expected.XDG_DATA_HOME
                                    : expected.WORKBENCH_CREDENTIALS_DIR
                            )
                        );
                        if (root) {
                            const path =
                                name === 'opencode'
                                    ? join(root, 'opencode/auth.json')
                                    : name === 'pi'
                                      ? join(root, 'auth.json')
                                      : join(root, 'claude-code/settings.json');
                            expect(await readFile(path, 'utf8')).toBe(
                                'placeholder-member-sign-in'
                            );
                        }
                        if (name === 'claude-code' && placement === 'host')
                            expect(
                                await readFile(
                                    join(
                                        runtime.environment.HOME ?? '',
                                        '.claude/fixture-keychain'
                                    ),
                                    'utf8'
                                )
                            ).toBe('placeholder-member-keychain');
                    };
                    const execution = new WorkerPartExecution(
                        workbench,
                        dependencies,
                        new WorkerPartFiles(f.server.url, host.root),
                        host.root,
                        host.output,
                        []
                    );
                    const part =
                        kind === 'agent'
                            ? { kind, start: { kind: 'empty' as const } }
                            : {
                                  kind,
                                  start: { kind: 'empty' as const },
                                  work: await f.archive({}),
                                  hidden: await f.hidden(),
                              };
                    const result = await execution.run(part, 'Work', 1);
                    expect(result.broken).toBeNull();
                    expect(f.sessions).toBe(1);
                } finally {
                    await ordinary.cleanup();
                    await host.cleanup();
                    await f.clean();
                }
            });
        }
    }
}
