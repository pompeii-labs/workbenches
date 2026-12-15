import { afterEach, describe, expect, test } from 'bun:test';
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConnectionCheck } from '../src/connections/check.js';
import { NativeCredentialFile } from '../src/connections/nativecredentials.js';
import { ConnectionSetup } from '../src/connections/setup.js';
import { OutcomeOutput } from '../src/outcomes/output.js';
import { RunnerRegistry } from '../src/runners/registry.js';
import type { PreparedRunner } from '../src/runners/runner.js';
import { RunEvents } from '../src/runs/events.js';
import { RunStore } from '../src/runs/index.js';
import { ExecutionPreparation } from '../src/runs/preparation.js';
import { DockerBuildContext } from '../src/runtimes/docker/build-context.js';
import { DockerCredentialVolume } from '../src/runtimes/docker/credentials.js';
import {
    type DockerCommandResult,
    DockerManagedContainers,
    DockerRuntimeProvider,
} from '../src/runtimes/docker/index.js';
import { DockerRunContainers } from '../src/runtimes/docker/liveness.js';
import { DockerMountPlan } from '../src/runtimes/docker/mounts.js';
import { RuntimeRegistry } from '../src/runtimes/index.js';
import { RuntimeSmoke } from '../src/runtimes/smoke.js';
import type { ResolvedWorkbench, SpawnedRunner } from '../src/types.js';
import { NodeHost } from '../src/workbench/host.js';
import { RuntimeProviderContract } from './runtime-provider-contract.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true }))
    );
});

describe('Docker runtime provider', () => {
    test('aborting smoke stops its clients and removes its run-labeled containers', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/core:0.1.0' });
        const controller = new AbortController();
        const entered = Promise.withResolvers<void>();
        const commands: string[][] = [];
        const respond = dockerMock(commands);
        const run = { id: RunStore.createId(), scope: RunStore.scope(fixture.root) };
        let processes = 0;
        const containers = new Set<string>();
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: async (command, options) => {
                expect(options?.signal).toBe(controller.signal);
                if (!command.includes('command -v "$1" 2>/dev/null'))
                    return respond(command);
                expect(command).toContain(`dev.workbenches.run=${run.id}`);
                containers.add('abcdef123456');
                processes++;
                entered.resolve();
                return new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener(
                        'abort',
                        () => {
                            processes--;
                            reject(controller.signal.reason);
                        },
                        { once: true }
                    );
                });
            },
        });
        const checking = new RuntimeSmoke({
            workbench: fixture.workbench,
            workspaceDirectory: fixture.root,
            registry: new RuntimeRegistry([provider]),
            signal: controller.signal,
            run,
            home: fixture.root,
            environment: {},
        })
            .check()
            .catch((error: unknown) => {
                entered.reject(error);
                return error;
            });
        await entered.promise;
        controller.abort(new Error('Launch expired'));
        expect(await checking).toBeInstanceOf(Error);
        await new DockerRunContainers(
            {
                findExecutable: () => '/usr/bin/docker',
                command: async (command, options) => {
                    expect(options?.timeout).toBe(10_000);
                    if (command.includes('ls')) {
                        expect(command).toContain(
                            `label=dev.workbenches.run=${run.id}`
                        );
                        return result(0, [...containers].join('\n'));
                    }
                    for (const id of command.slice(4)) containers.delete(id);
                    return result(0);
                },
            },
            {}
        ).remove(run.id);
        expect(processes).toBe(0);
        expect(containers.size).toBe(0);
    });
    test('maps only the per-run outbox, not sibling run metadata, into the container', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/core:0.1.0' });
        const home = await mkdtemp(join(tmpdir(), 'outbox-docker-test-'));
        temporaryDirectories.push(home);
        const output = await OutcomeOutput.create(home, RunStore.createId());
        let spawnedCommand: string[] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            spawn(command) {
                spawnedCommand = command;
                return { exited: Promise.resolve(0), kill() {} };
            },
        }).prepare({ ...request(fixture), outcome: { directory: output.directory } });
        try {
            expect(runtime.environment.WORKBENCH_OUTPUT_DIR).toBe('/outbox');
            expect(runtime.pathFor(join(output.directory, 'report.html'))).toBe(
                '/outbox/report.html'
            );
            expect(() =>
                runtime.pathFor(join(dirname(output.directory), 'run.json'))
            ).toThrow('Path is not staged');
            await runtime.preflight();
            runtime.launch({
                command: ['opencode', 'run', 'inspect'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(spawnedCommand).toContain(`${output.directory}:/outbox`);
            expect(spawnedCommand).not.toContain(
                `${dirname(output.directory)}:/outbox`
            );
        } finally {
            await runtime.cleanup();
            await output.cleanup();
        }
    });

    test('labels durable run containers without exposing the Workbench home', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const run = {
            id: RunStore.createId(),
            scope: RunStore.scope('/private/workbench/home'),
        };
        let spawnedCommand: string[] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            spawn(command) {
                spawnedCommand = command;
                return { exited: Promise.resolve(0), kill() {} };
            },
        }).prepare({ ...request(fixture), run });
        try {
            await runtime.preflight();
            runtime.launch({
                command: ['opencode', 'run', 'inspect'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });

            expect(spawnedCommand).toContain('dev.workbenches.managed=true');
            expect(spawnedCommand).toContain(`dev.workbenches.run=${run.id}`);
            expect(spawnedCommand).toContain(`dev.workbenches.scope=${run.scope}`);
            expect(spawnedCommand.join(' ')).not.toContain('/private/workbench/home');
        } finally {
            await runtime.cleanup();
        }
    });

    test('discovers and removes only valid managed containers in one storage scope', async () => {
        const scope = RunStore.scope('/private/workbench/home');
        const runId = RunStore.createId();
        const commands: string[][] = [];
        const containers = await DockerManagedContainers.connect(scope, {
            findExecutable: () => '/usr/bin/docker',
            command: async (command) => {
                commands.push(command);
                if (command[1] === 'version') return result(0, '28.1.1\n');
                if (command[1] === 'container' && command[2] === 'ls') {
                    return result(
                        0,
                        [
                            `${'a'.repeat(12)}\tworkbench-${'1'.repeat(20)}\t${runId}`,
                            `invalid\tworkbench-${'2'.repeat(20)}\t${runId}`,
                            `${'b'.repeat(12)}\tunrelated\t${runId}`,
                        ].join('\n')
                    );
                }
                if (command[1] === 'container' && command[2] === 'rm') {
                    return result(0);
                }
                throw new Error(`Unexpected Docker command: ${command.join(' ')}`);
            },
        });
        if (!containers) throw new Error('Expected a managed container store');

        const listed = await containers.list();
        expect(listed).toEqual([
            {
                id: 'a'.repeat(12),
                name: `workbench-${'1'.repeat(20)}`,
                runId,
            },
        ]);
        const first = listed[0];
        if (!first) throw new Error('Expected one managed container');
        await containers.remove(first);
        expect(commands.at(-1)).toEqual([
            '/usr/bin/docker',
            'container',
            'rm',
            '--force',
            'a'.repeat(12),
        ]);
        expect(commands.find((command) => command.includes('ls'))).toContain(
            `label=dev.workbenches.scope=${scope}`
        );
    });

    test('forwards a worker repository run its gh variables and no host paths', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const worker = new DockerMountPlan(
            request(fixture, {
                GH_TOKEN: '',
                GIT_TERMINAL_PROMPT: '0',
                GH_HOST: 'api.example.test',
                GH_ENTERPRISE_TOKEN: 'placeholder-proxy-credential',
                GH_REPO: 'acme/game',
                WORKBENCH_BRANCH: 'wb/run_1',
                GIT_CONFIG_GLOBAL: '/host/path/gitconfig',
                GH_CONFIG_DIR: '/host/path/gh',
                // GH_PROMPT_DISABLED is set but not listed.
                GH_PROMPT_DISABLED: '1',
                WORKBENCH_FORWARD: JSON.stringify([
                    'GH_TOKEN',
                    'GIT_TERMINAL_PROMPT',
                    'GH_HOST',
                    'GH_ENTERPRISE_TOKEN',
                    'GH_REPO',
                    'WORKBENCH_BRANCH',
                    'GH_UNSET_BY_WORKER',
                ]),
            })
        ).containerEnvironment();
        expect(worker).toMatchObject({
            GH_TOKEN: '',
            GIT_TERMINAL_PROMPT: '0',
            GH_HOST: 'api.example.test',
            GH_ENTERPRISE_TOKEN: 'placeholder-proxy-credential',
            GH_REPO: 'acme/game',
            WORKBENCH_BRANCH: 'wb/run_1',
        });
        // Only the listed names with a value; the list itself and host paths never.
        expect(worker).not.toHaveProperty('GH_PROMPT_DISABLED');
        expect(worker).not.toHaveProperty('GH_UNSET_BY_WORKER');
        expect(worker).not.toHaveProperty('WORKBENCH_FORWARD');
        expect(worker).not.toHaveProperty('GIT_CONFIG_GLOBAL');
        expect(worker).not.toHaveProperty('GH_CONFIG_DIR');
        // A normal run, even with these in its shell, forwards none of them.
        const normal = new DockerMountPlan(
            request(fixture, { GH_HOST: 'ghe.example.test', GH_REPO: 'acme/game' })
        ).containerEnvironment();
        expect(normal).not.toHaveProperty('GH_HOST');
        expect(normal).not.toHaveProperty('GH_REPO');
        expect(normal).not.toHaveProperty('GIT_TERMINAL_PROMPT');
        // An empty GH_TOKEN alone, which any caller may set for "no token", forwards nothing.
        const empty = new DockerMountPlan(
            request(fixture, {
                GH_TOKEN: '',
                GH_HOST: 'ghe.example.test',
                GH_REPO: 'acme/game',
            })
        ).containerEnvironment();
        expect(empty).not.toHaveProperty('GH_TOKEN');
        expect(empty).not.toHaveProperty('GH_HOST');
        expect(empty).not.toHaveProperty('GH_REPO');
    });

    test('reports unavailable host Docker dependencies before image work', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        await expect(
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => null,
            }).prepare(request(fixture))
        ).rejects.toThrow('Docker CLI is unavailable on the host');

        await expect(
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: async () => result(1, '', 'daemon stopped'),
            }).prepare(request(fixture))
        ).rejects.toThrow('Docker daemon is unavailable: daemon stopped');
    });

    test('requires Docker Workbenches to declare an image', async () => {
        const fixture = await createFixture({});
        await expect(
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: dockerMock([]),
            }).prepare(request(fixture))
        ).rejects.toThrow('Docker runtime requires an image or local image build');
    });

    test('requires authorization and preserves host paths for a host engine binding', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
            dockerEngine: true,
        });
        let resolvedSocket = false;
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            hostSocket: async () => {
                resolvedSocket = true;
                return { path: fixture.workbench.manifestPath, gid: 20 };
            },
        });

        await expect(provider.prepare(request(fixture))).rejects.toThrow(
            'Host Docker engine access requires explicit --allow-host-docker authorization'
        );
        expect(resolvedSocket).toBeFalse();

        let spawnedCommand: string[] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            hostSocket: async () => ({
                path: fixture.workbench.manifestPath,
                gid: 20,
            }),
            spawn(command) {
                spawnedCommand = command;
                return { exited: Promise.resolve(0), kill() {} };
            },
        }).prepare({
            ...request(fixture),
            authorizations: { hostDocker: true },
        });
        try {
            expect(runtime.workspaceDirectory).toBe(fixture.root);
            expect(runtime.environment).toMatchObject({
                DOCKER_HOST: 'unix:///var/run/docker.sock',
                WORKBENCH_DOCKER_ENGINE: 'host',
            });
            await runtime.preflight();
            runtime.launch({
                command: ['opencode', 'run', 'inspect'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(spawnedCommand).toContain(`${fixture.root}:${fixture.root}`);
            expect(spawnedCommand).toContain(
                `${fixture.workbench.manifestPath}:/var/run/docker.sock`
            );
            expect(spawnedCommand).toContain('--group-add');
            expect(spawnedCommand).toContain('20');
        } finally {
            await runtime.cleanup();
        }
    });

    test('rejects a non-Unix Docker context without falling back', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
            dockerEngine: true,
        });
        const mockedDocker = dockerMock([]);
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command) {
                if (command[1] === 'context') {
                    return Promise.resolve(result(0, 'tcp://docker.example:2376\n'));
                }
                return mockedDocker(command);
            },
        });

        await expect(
            provider.prepare({
                ...request(fixture),
                authorizations: { hostDocker: true },
            })
        ).rejects.toThrow(
            'Host Docker engine binding requires a Unix socket context; received tcp://docker.example:2376'
        );
    });

    test('pulls a published tag and runs from its immutable repository digest', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const commands: string[][] = [];
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
        });
        const runtime = await provider.prepare(request(fixture));
        try {
            expect(runtime.preparation).toEqual({
                kind: 'image',
                reference: 'ghcr.io/example/lux:0.1.0',
                immutableReference:
                    'ghcr.io/example/lux@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                action: 'pulled',
            });
            expect(commands).toContainEqual([
                '/usr/bin/docker',
                'image',
                'pull',
                '--quiet',
                'ghcr.io/example/lux:0.1.0',
            ]);
        } finally {
            await runtime.cleanup();
        }
    });

    test('reuses a locally available digest without pulling it again', async () => {
        const reference =
            'ghcr.io/example/lux@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const fixture = await createFixture({ image: reference });
        const commands: string[][] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
        }).prepare(request(fixture));
        try {
            expect(runtime.preparation).toMatchObject({
                action: 'cache-hit',
                immutableReference: reference,
            });
            expect(commands.some((command) => command.includes('pull'))).toBeFalse();
        } finally {
            await runtime.cleanup();
        }
    });

    test('builds a cached engine-managed Git layer for a repository run', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const commands: string[][] = [];
        let built = false;
        let dockerfile = '';
        let installer = '';
        const command = dockerMock(commands, {
            inspectRepository: () => built,
            imageUser: 'node',
            onBuild: async (args) => {
                const index = args.indexOf('--file');
                dockerfile = await readFile(args[index + 1] ?? '', 'utf8');
                installer = await readFile(
                    join(args.at(-1) ?? '', 'install.sh'),
                    'utf8'
                );
                built = true;
            },
        });
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command,
        });
        const input = {
            ...request(fixture),
            repository: {
                name: 'example/project',
                revision: 'main',
                delivery: 'pr' as const,
            },
        };
        const first = await provider.prepare(input);
        const second = await provider.prepare(input);
        try {
            expect(first.preparation?.reference).toStartWith(
                'workbench-repository-tools:'
            );
            expect(first.preparation?.action).toBe('built');
            expect(second.preparation?.action).toBe('cache-hit');
            expect(dockerfile).toContain('USER root');
            expect(dockerfile).toContain('USER node');
            expect(dockerfile).toContain('COPY install.sh');
            expect(installer).toContain('github-cli');
            expect(installer).toContain('git gh');
            expect(
                commands.filter((candidate) => candidate[1] === 'buildx')
            ).toHaveLength(1);
        } finally {
            await first.cleanup();
            await second.cleanup();
        }
    });

    test('uses the content-addressed tag as the Git layer base for a locally built image', async () => {
        const fixture = await createFixture({ localBuild: true });
        const commands: string[][] = [];
        let localBuilt = false;
        let toolsBuilt = false;
        let dockerfile = '';
        const command = dockerMock(commands, {
            inspectLocal: () => localBuilt,
            inspectRepository: () => toolsBuilt,
            onBuild: async (args) => {
                const tag = args[args.indexOf('--tag') + 1] ?? '';
                if (tag.startsWith('workbench-local/')) {
                    localBuilt = true;
                } else {
                    dockerfile = await readFile(
                        args[args.indexOf('--file') + 1] ?? '',
                        'utf8'
                    );
                    toolsBuilt = true;
                }
            },
        });
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command,
        }).prepare({
            ...request(fixture),
            repository: {
                name: 'example/project',
                revision: 'main',
                delivery: 'pr',
            },
        });
        try {
            expect(dockerfile).toMatch(/^FROM workbench-local\/lux-core:[a-f0-9]+\n/);
            expect(dockerfile).not.toContain('FROM sha256:');
            expect(
                commands.filter((candidate) => candidate[1] === 'buildx')
            ).toHaveLength(2);
        } finally {
            await runtime.cleanup();
        }
    });

    test('remaps packaged runner configuration into the container', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const runnerConfigPath = join(fixture.packageDirectory, 'opencode.json');
        await writeFile(runnerConfigPath, '{"share":"disabled"}\n');
        fixture.workbench.runnerConfigPath = runnerConfigPath;
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
        }).prepare(request(fixture));
        try {
            expect(runtime.workbench.runnerConfigPath).toBe('/workbench/opencode.json');
        } finally {
            await runtime.cleanup();
        }
    });

    test('does not create or mount credential storage while preparing an image build', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const commands: string[][] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
        }).prepare(buildRequest(fixture));
        try {
            expect(
                commands.some(
                    (command) => command[1] === 'volume' && command[2] === 'create'
                )
            ).toBeFalse();
            expect(runtime.environment.WORKBENCH_CREDENTIALS_DIR).toBeUndefined();
        } finally {
            await runtime.cleanup();
        }
    });

    test('runs native authentication in the runner credential volume', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const commands: string[][] = [];
        let interactiveCommand: string[] = [];
        let interactiveEnvironment = '';
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
            interact(command, options) {
                interactiveCommand = command;
                interactiveEnvironment = containerEnvironmentOf(command, options.env);
                return Promise.resolve(0);
            },
            user: () => ({ uid: 501, gid: 20 }),
        }).prepare({ ...request(fixture), purpose: 'connect' });
        try {
            await expect(
                runtime.interact({
                    command: ['opencode', 'auth', 'login'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                })
            ).resolves.toBe(0);
            const volume = DockerCredentialVolume.nameFor('opencode');
            expect(
                commands.some(
                    (command) =>
                        command[1] === 'volume' &&
                        command[2] === 'create' &&
                        command[3] === volume
                )
            ).toBeTrue();
            expect(interactiveCommand).toContain(`${volume}:/workbench-credentials`);
            expect(interactiveCommand).toContain('--interactive');
            expect(interactiveEnvironment).toContain(
                'XDG_DATA_HOME=/workbench-credentials\n'
            );
        } finally {
            await runtime.cleanup();
        }
    });

    test("mounts the sign-ins a worker names instead of the home's volume", async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const root = join(fixture.root, 'member', '.local', 'share');
        await mkdir(join(root, 'opencode'), { recursive: true });
        await writeFile(join(root, 'opencode', 'auth.json'), '{"openai":{}}\n');
        const commands: string[][] = [];
        let interactiveCommand: string[] = [];
        let interactiveEnvironment = '';
        const prepared = request(fixture);
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
            interact(command, options) {
                interactiveCommand = command;
                interactiveEnvironment = containerEnvironmentOf(command, options.env);
                return Promise.resolve(0);
            },
            user: () => ({ uid: 501, gid: 20 }),
        }).prepare({
            ...prepared,
            environment: { ...prepared.environment, WORKBENCH_CREDENTIAL_ROOT: root },
        });
        try {
            await runtime.interact({
                command: ['opencode', 'auth', 'list'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(commands.some((command) => command[1] === 'volume')).toBeFalse();
            expect(interactiveCommand).toContain(
                `type=bind,source=${root},target=/workbench-credentials`
            );
            expect(interactiveEnvironment).toContain(
                'XDG_DATA_HOME=/workbench-credentials\n'
            );
            expect(interactiveEnvironment).not.toContain('WORKBENCH_CREDENTIAL_ROOT');
            expect(runtime.credentialRoot).toBe('/workbench-credentials');
            // The host reads and renews the member's own file.
            expect(await runtime.credentials?.read('opencode/auth.json')).toBe(
                '{"openai":{}}\n'
            );
        } finally {
            await runtime.cleanup();
        }
    });

    test('connects a native-only provider through the runtime registry and reports it saved', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const volume = new Map<string, string>();
        const base = dockerMock([]);
        const authFile = '/workbench-credentials/opencode/auth.json';
        // The registry wraps each prepared runtime, the path a real connect takes.
        const registry = new RuntimeRegistry([
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                user: () => ({ uid: 501, gid: 20 }),
                command: async (command, options) => {
                    const path = command.at(-1) ?? '';
                    if (
                        command[1] === 'run' &&
                        path.startsWith('/workbench-credentials/')
                    ) {
                        if (options?.input === undefined) {
                            return result(0, volume.get(path) ?? '');
                        }
                        volume.set(path, options.input);
                        return result(0);
                    }
                    // What `opencode auth list` prints for the volume's entries.
                    if (
                        command[1] === 'run' &&
                        command.some((part) => part.includes('opencode auth list'))
                    ) {
                        const entries = Object.keys(
                            JSON.parse(volume.get(authFile) ?? '{}')
                        );
                        return result(
                            0,
                            entries.map((name) => `●  ${name} api\n`).join('')
                        );
                    }
                    return base(command);
                },
            }),
        ]);
        const runner: PreparedRunner = {
            name: 'opencode',
            failureLabel: 'OpenCode',
            assets: [],
            build: () => ({ command: [], cwd: '/workspace', env: {} }),
            native: (runtime, command) => ({
                command,
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            }),
            publicInvocation: () => ({}),
            events: () => ({
                consume: () => ({ events: [] }),
                summary: () => ({ finalText: '', turnCompleted: false }),
            }),
            startSession: () => Promise.reject(new Error('unused')),
            cleanup: async () => {},
        };
        const setup = new ConnectionSetup({
            home: fixture.root,
            target: {
                runtime: 'docker',
                harness: 'opencode',
                provider: 'openrouter',
                method: {
                    id: 'native',
                    label: 'OpenRouter sign-in',
                    nativeProvider: 'openrouter',
                    authenticationMethod: 'native',
                },
            },
            environment: {},
            workbench: {
                workbench: fixture.workbench,
                reference: 'lux-core',
                workspaceDirectory: fixture.root,
            },
            check: (options) =>
                new ConnectionCheck({
                    ...options,
                    runtimes: registry,
                    runners: openCodePreparing(runner),
                }),
        });

        await expect(
            setup.save(NativeCredentialFile.for('opencode').apiKey('fixture-key'))
        ).resolves.toEqual({ ready: true, saved: true, fromEnvironment: false });
        expect(JSON.parse(volume.get(authFile) ?? '{}')).toEqual({
            openrouter: { type: 'api', key: 'fixture-key' },
        });
        await expect(setup.verify()).resolves.toMatchObject({ ready: true });
    });

    test('runs authenticate from the stored volume entry with no provider variable', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const home = join(fixture.root, 'home');
        const native = join(fixture.root, 'native');
        await mkdir(native, { recursive: true });
        const volumeName = DockerCredentialVolume.nameFor('opencode');
        const authFile = '/workbench-credentials/opencode/auth.json';
        // What connect stored: the volume, keyed by path inside the container.
        const volume = new Map([
            [authFile, '{"openrouter":{"type":"api","key":"fixture-key"}}\n'],
        ]);
        const base = dockerMock([]);
        const launched: { argv: string[]; environment: string }[] = [];
        const registry = new RuntimeRegistry([
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                user: () => ({ uid: 501, gid: 20 }),
                command: async (command, options) => {
                    // `opencode auth list` reads the data home the container is given.
                    if (
                        command[1] === 'run' &&
                        command.some((part) => part.includes('opencode auth list'))
                    ) {
                        const dataHome = containerEnvironmentOf(
                            command,
                            options?.env
                        ).match(/^XDG_DATA_HOME=(.*)$/m)?.[1];
                        const listed =
                            command.includes(`${volumeName}:/workbench-credentials`) &&
                            volume.has(`${dataHome}/opencode/auth.json`);
                        return result(0, listed ? '●  OpenRouter api\n' : '');
                    }
                    return base(command);
                },
                spawn: (command, options) => {
                    launched.push({
                        argv: command,
                        environment: containerEnvironmentOf(command, options.env),
                    });
                    return { exited: Promise.resolve(0) };
                },
            }),
        ]);
        const runner: PreparedRunner = {
            name: 'opencode',
            failureLabel: 'OpenCode',
            assets: [],
            build: () => ({ command: [], cwd: '/workspace', env: {} }),
            native: (runtime, command) => ({
                command,
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            }),
            publicInvocation: () => ({}),
            events: () => ({
                consume: () => ({ events: [] }),
                summary: () => ({ finalText: '', turnCompleted: false }),
            }),
            startSession: () => Promise.reject(new Error('unused')),
            cleanup: async () => {},
        };
        const events = new RunEvents({
            runId: RunStore.createId(),
            runner: 'opencode',
        });
        const preparation = new ExecutionPreparation(
            {
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                events,
                mode: 'session',
                home,
                captureOutcomes: false,
                session: { id: 'wb_fixture', directory: native },
            },
            {
                environment: {},
                runtimes: registry,
                runners: openCodePreparing(runner),
            }
        );
        try {
            const prepared = await preparation.prepare();
            expect(prepared.configuration.provider).toBe('openrouter');
            expect(prepared.runtime.credentials).toBeDefined();
            prepared.runtime.launchService(() => ({
                command: ['opencode', 'serve'],
                cwd: prepared.runtime.workspaceDirectory,
                env: prepared.runtime.environment,
            }));
            const [server] = launched;
            if (!server) throw new Error('The run did not launch the runner');
            expect(server.argv).toContain(`${volumeName}:/workbench-credentials`);
            const dataHome = server.environment.match(/^XDG_DATA_HOME=(.*)$/m)?.[1];
            expect(dataHome).toBe('/workbench-credentials');
            expect(volume.has(`${dataHome}/opencode/auth.json`)).toBeTrue();
            expect(server.environment).not.toContain('OPENROUTER_API_KEY');
        } finally {
            await preparation.cleanup();
        }
    });

    test('hands the credential volume to the host user from a root helper', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const commands: string[][] = [];
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock(commands),
            user: () => ({ uid: 501, gid: 20 }),
        }).prepare({ ...request(fixture), purpose: 'connect' });
        try {
            const chown = commands.find((command) =>
                command.includes('chown "$1:$2" /workbench-credentials')
            );
            if (!chown) throw new Error('The credential volume was not initialized');
            // Images whose default user is not root could not chown the volume otherwise.
            expect(chown[chown.indexOf('--user') + 1]).toBe('0:0');
            expect(chown.slice(-2)).toEqual(['501', '20']);
            expectIsolatedHelper(chown);
            // chown needs exactly one capability back after dropping all of them.
            expect(chown[chown.indexOf('--cap-add') + 1]).toBe('CHOWN');
        } finally {
            await runtime.cleanup();
        }
    });

    test('keeps a credential volume only for runners with a credential file', async () => {
        for (const [runner, kept] of [
            ['opencode', true],
            ['pi', true],
            ['claude-code', true],
        ] as const) {
            const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
            fixture.workbench.manifest.runner = runner;
            const commands: string[][] = [];
            let launched: string[] = [];
            const runtime = await new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: dockerMock(commands),
                interact(command) {
                    launched = command;
                    return Promise.resolve(0);
                },
                user: () => ({ uid: 501, gid: 20 }),
            }).prepare({ ...request(fixture), purpose: 'connect' });
            try {
                await runtime.interact({
                    command: [runner, '--version'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                });
                const volume = DockerCredentialVolume.nameFor(runner);
                const created = commands.some(
                    (command) => command[1] === 'volume' && command[2] === 'create'
                );
                const helpers = commands.some((command) =>
                    command.join(' ').includes('/workbench-credentials')
                );
                expect({ runner, created, helpers }).toEqual({
                    runner,
                    created: kept,
                    helpers: kept,
                });
                expect(Boolean(runtime.credentials)).toBe(kept);
                expect(launched.includes(`${volume}:/workbench-credentials`)).toBe(
                    kept
                );
                expect(launched.join(' ').includes('/workbench-credentials')).toBe(
                    kept
                );
            } finally {
                await runtime.cleanup();
            }
        }
    });

    test('writes credential files through a labeled offline helper with content on stdin', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        const helpers: Array<{ command: string[]; input?: string }> = [];
        const volume = new Map<string, string>();
        const base = dockerMock([]);
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: async (command, options) => {
                const path = command.at(-1) ?? '';
                if (
                    command[1] === 'run' &&
                    path.startsWith('/workbench-credentials/')
                ) {
                    helpers.push({
                        command,
                        ...(options?.input !== undefined
                            ? { input: options.input }
                            : {}),
                    });
                    if (options?.input !== undefined) {
                        volume.set(path, options.input);
                        return result(0);
                    }
                    return result(0, volume.get(path) ?? '');
                }
                return base(command);
            },
            user: () => ({ uid: 501, gid: 20 }),
        }).prepare({ ...request(fixture), purpose: 'connect' });
        try {
            const files = runtime.credentials;
            if (!files) throw new Error('Docker did not expose its credential volume');
            expect(await files.read('opencode/auth.json')).toBeUndefined();
            await files.write(
                'opencode/auth.json',
                '{"openrouter":{"key":"fixture"}}\n'
            );
            expect(await files.read('opencode/auth.json')).toBe(
                '{"openrouter":{"key":"fixture"}}\n'
            );
            const write = helpers.find((helper) => helper.input !== undefined);
            expect(write?.input).toContain('fixture');
            for (const helper of helpers) {
                expect(helper.command.join(' ')).not.toContain('fixture');
                expectIsolatedHelper(helper.command);
                expect(helper.command[helper.command.indexOf('--user') + 1]).toBe(
                    '501:20'
                );
                expect(helper.command).toContain(
                    `${DockerCredentialVolume.nameFor('opencode')}:/workbench-credentials`
                );
            }
            expect(write?.command).toContain('--interactive');
            expect(write?.command.join('\n')).toContain(`trap 'rm -f "$1.tmp"' EXIT`);
            await expect(files.write('../escape', 'x')).rejects.toThrow(
                'Invalid credential path'
            );
        } finally {
            await runtime.cleanup();
        }
    });

    test("looks for the runner's declared executable, not its name", async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        fixture.workbench.manifest.runner = 'claude-code';
        const provider = (missing?: string) =>
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: dockerMock([], missing ? { missing } : {}),
                spawn: () => ({ exited: Promise.resolve(0) }),
            });
        const found = await provider().prepare(request(fixture));
        try {
            expect((await found.preflight()).runner).toEqual({
                name: 'claude-code',
                path: '/usr/local/bin/claude',
            });
        } finally {
            await found.cleanup();
        }
        const missing = await provider('claude').prepare(request(fixture));
        try {
            await expect(missing.preflight()).rejects.toThrow(
                'Runner CLI is unavailable in Docker image ghcr.io/example/lux@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: claude'
            );
        } finally {
            await missing.cleanup();
        }
    });

    test('refuses a declared name the Docker CLI reads itself', async () => {
        const fixture = await createFixture({ image: 'ghcr.io/example/lux:0.1.0' });
        fixture.workbench.manifest.env.DOCKER_PASSWORD = { required: false };
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            spawn: () => ({ exited: Promise.resolve(0) }),
        }).prepare(request(fixture));
        try {
            await expect(runtime.preflight()).rejects.toThrow(
                'A Docker run cannot pass DOCKER_PASSWORD to the container: the Docker CLI reads that name itself'
            );
        } finally {
            await runtime.cleanup();
        }
    });

    test('fails smoke on a missing in-image tool before spawning a runner', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
            tools: ['cargo', 'lux'],
        });
        let spawned = false;
        const runtime = await new RuntimeRegistry([
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: dockerMock([], { missing: 'lux' }),
                spawn: () => {
                    spawned = true;
                    return { exited: Promise.resolve(0) };
                },
            }),
        ])
            .resolve('docker')
            .prepare(request(fixture));
        try {
            await expect(runtime.preflight()).rejects.toThrow(
                'Required CLI tool is unavailable in Docker image ghcr.io/example/lux@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: lux'
            );
            expect(spawned).toBeFalse();
        } finally {
            await runtime.cleanup();
        }
    });

    test('checks in-image commands and assets concurrently', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
            tools: ['cargo', 'lux'],
        });
        const mockedDocker = dockerMock([]);
        let active = 0;
        let peak = 0;
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            async command(command) {
                const preflight =
                    command[1] === 'run' &&
                    (command.includes('command -v "$1" 2>/dev/null') ||
                        command.includes('test -r "$1"'));
                if (!preflight) return mockedDocker(command);
                active += 1;
                peak = Math.max(peak, active);
                await Bun.sleep(2);
                try {
                    return await mockedDocker(command);
                } finally {
                    active -= 1;
                }
            },
        }).prepare(request(fixture));
        try {
            await runtime.preflight();
            expect(peak).toBeGreaterThan(1);
        } finally {
            await runtime.cleanup();
        }
    });

    test('mounts only declared assets and isolates model provider credentials', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        let spawnedCommand: string[] = [];
        let containerEnvironment = '';
        const commands: string[][] = [];
        const dockerEnvironments: Array<{
            command: string[];
            environment: Record<string, string | undefined>;
        }> = [];
        const mockedDocker = dockerMock(commands);
        const stdout = new Response('runner output').body as ReadableStream<Uint8Array>;
        const stderr = new Response('runner diagnostic')
            .body as ReadableStream<Uint8Array>;
        const child: SpawnedRunner = { exited: Promise.resolve(0), kill() {} };
        Object.defineProperties(child, {
            stdout: { value: stdout, enumerable: false },
            stderr: { value: stderr, enumerable: false },
        });
        const temporary = await readdir(tmpdir());
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command, options) {
                dockerEnvironments.push({ command, environment: options?.env ?? {} });
                return mockedDocker(command);
            },
            spawn(command, options) {
                spawnedCommand = command;
                containerEnvironment = containerEnvironmentOf(command, options.env);
                return child;
            },
            user: () => ({ uid: 501, gid: 20 }),
        }).prepare(request(fixture, { OPENROUTER_API_KEY: 'super-secret-value' }));
        try {
            await runtime.preflight();
            const process = runtime.launch({
                command: ['opencode', 'run', '--format', 'json', 'inspect'],
                cwd: '/workspace',
                env: {
                    ...runtime.environment,
                    OPENROUTER_API_KEY: 'super-secret-value',
                    OPENCODE_CONFIG_CONTENT: '{"share":"disabled"}',
                },
            });
            expect(spawnedCommand).toContain('--network');
            expect(spawnedCommand).toContain('bridge');
            expect(spawnedCommand).toContain('--read-only');
            expect(spawnedCommand).toContain('501:20');
            expect(spawnedCommand).toContain(
                `${DockerCredentialVolume.nameFor('opencode')}:/workbench-credentials`
            );
            // The secret reaches the container by name, never through argv or a file.
            expect(spawnedCommand.join(' ')).not.toContain('super-secret-value');
            expect(spawnedCommand).not.toContain('--env-file');
            expect(await readdir(tmpdir())).toEqual(temporary);
            expect(containerEnvironment).toContain(
                'OPENROUTER_API_KEY=super-secret-value\n'
            );
            expect(spawnedCommand).toContain(`${fixture.root}:/workspace`);
            expect(spawnedCommand).toContain(
                `${fixture.packageDirectory}:/workbench:ro`
            );
            expect(spawnedCommand).toContain(
                `${fixture.packageDirectory}:/workspace/.workbenches/core:ro`
            );
            const preflightCommands = commands.filter(
                (command) =>
                    command[1] === 'run' &&
                    command.includes('command -v "$1" 2>/dev/null')
            );
            expect(preflightCommands.length).toBeGreaterThan(0);
            for (const command of preflightCommands) {
                expect(command).toContain('--read-only');
                expect(command[command.indexOf('--network') + 1]).toBe('none');
                expect(command).toContain('501:20');
                expect(command).toContain(`${fixture.root}:/workspace`);
                expect(command).toContain(`${fixture.packageDirectory}:/workbench:ro`);
                expect(command).toContain(
                    `${fixture.packageDirectory}:/workspace/.workbenches/core:ro`
                );
            }
            expect(
                dockerEnvironments
                    .filter(({ command }) => command[1] !== 'run')
                    .every(
                        ({ environment }) =>
                            environment.OPENROUTER_API_KEY === undefined
                    )
            ).toBeTrue();
            expect(process.stdout).toBe(stdout);
            expect(process.stderr).toBe(stderr);
            const tmpfs = spawnedCommand[spawnedCommand.indexOf('--tmpfs') + 1];
            expect(tmpfs).toContain('nosuid,nodev');
            expect(tmpfs).not.toContain('size=');
            await process.exited;
            runtime.cancel(process);
        } finally {
            await runtime.cleanup();
        }
    });

    test('mounts named workspaces at deterministic paths with declared access', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const api = await mkdtemp(join(tmpdir(), 'workbench-api-test-'));
        const schemas = await mkdtemp(join(tmpdir(), 'workbench-schemas-test-'));
        temporaryDirectories.push(api, schemas);
        let spawnedCommand: string[] = [];
        let containerEnvironment = '';
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command: dockerMock([]),
            spawn(command, options) {
                spawnedCommand = command;
                containerEnvironment = containerEnvironmentOf(command, options.env);
                return { exited: Promise.resolve(0), kill() {} };
            },
        }).prepare({
            ...request(fixture),
            assets: [
                ...request(fixture).assets,
                { path: api, access: 'read-write', workspace: 'api' },
                { path: schemas, access: 'read-only', workspace: 'schemas' },
            ],
        });
        try {
            expect(runtime.workspaces).toEqual([
                { name: 'api', path: '/workspaces/api', access: 'read-write' },
                {
                    name: 'schemas',
                    path: '/workspaces/schemas',
                    access: 'read-only',
                },
            ]);
            await runtime.preflight();
            runtime.launch({
                command: ['opencode', 'run', 'inspect'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(spawnedCommand).toContain(`${api}:/workspaces/api`);
            expect(spawnedCommand).toContain(`${schemas}:/workspaces/schemas:ro`);
            expect(containerEnvironment).toContain(
                'WORKBENCH_WORKSPACE_API=/workspaces/api\n'
            );
            expect(containerEnvironment).toContain(
                'WORKBENCH_WORKSPACE_SCHEMAS=/workspaces/schemas\n'
            );
        } finally {
            await runtime.cleanup();
        }
    });

    test('publishes loopback services and preserves piped session input', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        let spawnedCommand: string[] = [];
        let spawnedInput: string | undefined;
        const mockedDocker = dockerMock([]);
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command) {
                if (command[1] === 'port') {
                    return Promise.resolve(result(0, '127.0.0.1:49153\n'));
                }
                return mockedDocker(command);
            },
            spawn(command, options) {
                spawnedCommand = command;
                spawnedInput = options.stdin;
                return {
                    exited: Promise.resolve(0),
                    stdin: {
                        write() {},
                    },
                    kill() {},
                };
            },
        }).prepare(request(fixture));
        try {
            await runtime.preflight();
            const service = runtime.launchService((binding) => ({
                command: [
                    'opencode',
                    'serve',
                    '--hostname',
                    binding.hostname,
                    '--port',
                    String(binding.port),
                ],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            }));
            expect(spawnedCommand).toContain('--publish');
            expect(spawnedCommand).toContain('127.0.0.1::4096');
            expect(spawnedCommand).toContain('0.0.0.0');
            await expect(service.resolveUrl('http://0.0.0.0:4096')).resolves.toBe(
                'http://127.0.0.1:49153/'
            );

            runtime.launchSession(
                {
                    command: ['pi', '--mode', 'rpc'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                },
                { stdin: 'pipe' }
            );
            expect(spawnedInput).toBe('pipe');
            expect(spawnedCommand).toContain('--interactive');
        } finally {
            await runtime.cleanup();
        }
    });

    test('removes a cancelled container and surfaces cleanup failures', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const commands: string[][] = [];
        const mockedDocker = dockerMock(commands);
        let killed = false;
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command) {
                if (command[1] === 'container') {
                    commands.push(command);
                    return Promise.resolve(
                        result(1, '', 'daemon refused container removal')
                    );
                }
                return mockedDocker(command);
            },
            spawn() {
                return {
                    exited: new Promise(() => {}),
                    kill() {
                        killed = true;
                    },
                };
            },
        }).prepare(request(fixture));
        await runtime.preflight();
        const process = runtime.launch({
            command: ['opencode', 'run', 'inspect'],
            cwd: runtime.workspaceDirectory,
            env: runtime.environment,
        });

        runtime.cancel(process);
        expect(killed).toBeTrue();
        await expect(runtime.cleanup()).rejects.toThrow(
            'Failed to remove container: daemon refused container removal'
        );
        expect(
            commands.some(
                (command) =>
                    command[1] === 'container' &&
                    command[2] === 'rm' &&
                    command.includes('--force')
            )
        ).toBeTrue();
    });

    test('removes the container of a run whose signal was cancelled', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const commands: string[][] = [];
        const mockedDocker = dockerMock(commands);
        const controller = new AbortController();
        const exited = Promise.withResolvers<number>();
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            async command(command, options) {
                options?.signal?.throwIfAborted();
                if (command[1] === 'container' && command[2] === 'rm')
                    exited.resolve(137);
                return mockedDocker(command);
            },
            // The container ignores the polite stop, so only its removal ends it.
            spawn() {
                return { exited: exited.promise, kill() {} };
            },
        }).prepare({ ...request(fixture), signal: controller.signal });
        await runtime.preflight();
        const process = runtime.launch({
            command: ['opencode', 'serve'],
            cwd: runtime.workspaceDirectory,
            env: runtime.environment,
        });

        controller.abort();
        runtime.cancel(process);
        expect(await process.exited).toBe(137);
        await expect(runtime.cleanup()).resolves.toBeUndefined();
    });

    test('waits for an in-progress container removal to finish', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
        });
        const commands: string[][] = [];
        const mockedDocker = dockerMock(commands);
        let inspections = 0;
        const runtime = await new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command) {
                if (command[1] === 'container' && command[2] === 'rm') {
                    commands.push(command);
                    return Promise.resolve(
                        result(
                            1,
                            '',
                            'removal of container workbench-fixture is already in progress'
                        )
                    );
                }
                if (command[1] === 'container' && command[2] === 'inspect') {
                    commands.push(command);
                    inspections += 1;
                    return Promise.resolve(
                        inspections === 1
                            ? result(0, 'still present')
                            : result(1, '', 'No such container')
                    );
                }
                return mockedDocker(command);
            },
            spawn() {
                return { exited: new Promise(() => {}), kill() {} };
            },
        }).prepare(request(fixture));

        await runtime.preflight();
        const process = runtime.launchSession(
            {
                command: ['pi', '--mode', 'rpc'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            },
            { stdin: 'pipe' }
        );
        runtime.cancel(process);

        await expect(runtime.cleanup()).resolves.toBeUndefined();
        expect(inspections).toBe(2);
    });

    test('passes multi-line values to the container by name', async () => {
        const fixture = await createFixture({
            image: 'ghcr.io/example/lux:0.1.0',
            env: { PROJECT_TOKEN: { required: true } },
        });
        const runs: Array<{
            command: string[];
            environment: Record<string, string | undefined>;
        }> = [];
        const mocked = dockerMock([]);
        const runtime = await new RuntimeRegistry([
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: (command, options) => {
                    if (command[1] === 'run')
                        runs.push({ command, environment: options?.env ?? {} });
                    return mocked(command);
                },
            }),
        ])
            .resolve('docker')
            .prepare(request(fixture, { PROJECT_TOKEN: 'line-one\nline-two' }));
        try {
            await runtime.preflight();
            const forwarding = runs.filter((run) =>
                run.command.some(
                    (argument, index) =>
                        argument === '--env' &&
                        run.command[index + 1] === 'PROJECT_TOKEN'
                )
            );
            expect(forwarding.length).toBeGreaterThan(0);
            for (const run of runs) {
                expect(run.command.join(' ')).not.toContain('line-one');
            }
            for (const run of forwarding) {
                expect(run.environment.PROJECT_TOKEN).toBe('line-one\nline-two');
            }
        } finally {
            await runtime.cleanup();
        }
    });
});

describe('Docker build preparation', () => {
    test('stages only the declared context and excludes secret-bearing paths', async () => {
        const fixture = await createFixture({ localBuild: true });
        await writeFile(join(fixture.root, 'safe.txt'), 'safe\n');
        await writeFile(join(fixture.root, '.env'), 'TOKEN=do-not-copy\n');
        await mkdir(join(fixture.root, '.git'));
        await writeFile(join(fixture.root, '.git', 'config'), 'private path\n');
        const staged = await DockerBuildContext.stage(fixture.workbench);
        try {
            expect(await readFile(join(staged.context, 'safe.txt'), 'utf8')).toBe(
                'safe\n'
            );
            await expect(stat(join(staged.context, '.env'))).rejects.toThrow();
            await expect(stat(join(staged.context, '.git'))).rejects.toThrow();
            expect(staged.excludedPaths).toEqual(['.env', '.git']);
            expect(staged.digest).toMatch(/^[a-f0-9]{64}$/);
        } finally {
            await staged.cleanup();
        }
    });

    test('builds once under a content-addressed tag and then reuses it', async () => {
        const fixture = await createFixture({ localBuild: true });
        const commands: string[][] = [];
        let built = false;
        const command = dockerMock(commands, {
            inspectLocal: () => built,
            onBuild: () => {
                built = true;
            },
        });
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command,
        });
        const first = await provider.prepare(request(fixture));
        const second = await provider.prepare(request(fixture));
        try {
            expect(first.preparation).toMatchObject({ action: 'built' });
            expect(second.preparation).toMatchObject({ action: 'cache-hit' });
            expect(
                commands.filter(
                    (candidate) => candidate[1] === 'buildx' && candidate[2] === 'build'
                )
            ).toHaveLength(1);
            expect(first.preparation?.cacheKey).toBe(second.preparation?.cacheKey);
        } finally {
            await first.cleanup();
            await second.cleanup();
        }
    });

    test('removes the staged context after an interrupted image build', async () => {
        const fixture = await createFixture({ localBuild: true });
        const commands: string[][] = [];
        const mockedDocker = dockerMock(commands);
        let stagedContext = '';
        const provider = new DockerRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/usr/bin/docker',
            command(command) {
                if (command[1] === 'buildx') {
                    commands.push(command);
                    stagedContext = command.at(-1) ?? '';
                    return Promise.resolve(result(130, '', 'build interrupted'));
                }
                return mockedDocker(command);
            },
        });

        await expect(provider.prepare(request(fixture))).rejects.toThrow(
            'Failed to build Docker image for lux-core: build interrupted'
        );
        expect(stagedContext).not.toBe('');
        await expect(stat(dirname(stagedContext))).rejects.toThrow();
    });

    test('rejects symlinks that escape the declared build context', async () => {
        const fixture = await createFixture({ localBuild: true });
        const outside = await mkdtemp(join(tmpdir(), 'workbench-docker-outside-'));
        temporaryDirectories.push(outside);
        await writeFile(join(outside, 'private.txt'), 'do not stage\n');
        await symlink(
            join(outside, 'private.txt'),
            join(fixture.packageDirectory, 'private-link')
        );

        await expect(DockerBuildContext.stage(fixture.workbench)).rejects.toThrow(
            'Absolute symlink is not allowed in Docker build context: .workbenches/core/private-link'
        );
    });

    test('rejects a declared build context that resolves outside the repository', async () => {
        const fixture = await createFixture({ localBuild: true });
        const outside = await mkdtemp(join(tmpdir(), 'workbench-docker-context-'));
        temporaryDirectories.push(outside);
        await writeFile(join(outside, 'file.txt'), 'outside\n');
        await symlink(outside, join(fixture.packageDirectory, 'outside-context'));
        if (
            !fixture.workbench.manifest.image ||
            typeof fixture.workbench.manifest.image === 'string'
        ) {
            throw new Error('Expected a local image fixture');
        }
        fixture.workbench.manifest.image.context = './outside-context';

        await expect(DockerBuildContext.stage(fixture.workbench)).rejects.toThrow(
            'Docker build context resolves outside the repository: ./outside-context'
        );
    });
});

function dockerMock(
    commands: string[][],
    options: {
        missing?: string;
        inspectLocal?: () => boolean;
        inspectRepository?: () => boolean;
        imageUser?: string;
        onBuild?: (command: string[]) => void | Promise<void>;
    } = {}
) {
    return async (command: string[]): Promise<DockerCommandResult> => {
        commands.push(command);
        if (command[1] === 'version') return result(0, '28.1.1\n');
        if (command[1] === 'buildx') {
            await options.onBuild?.(command);
            return result(0, 'built\n');
        }
        if (command[1] === 'image' && command[2] === 'pull') {
            return result(0, 'sha256:local\n');
        }
        if (command[1] === 'image' && command[2] === 'inspect') {
            const reference = command[3] ?? '';
            if (reference.startsWith('workbench-local/') && !options.inspectLocal?.()) {
                return result(1, '', 'No such image');
            }
            if (
                reference.startsWith('workbench-repository-tools:') &&
                !options.inspectRepository?.()
            ) {
                return result(1, '', 'No such image');
            }
            return result(
                0,
                `${JSON.stringify({
                    Id: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    RepoDigests: [
                        'ghcr.io/example/lux@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                    ],
                    ...(options.imageUser
                        ? { Config: { User: options.imageUser } }
                        : {}),
                })}\n`
            );
        }
        if (command[1] === 'volume' && command[2] === 'create') {
            return result(0, `${command[3] ?? ''}\n`);
        }
        if (command[1] === 'run') {
            const requested = command.at(-1);
            if (command.includes('command -v "$1" 2>/dev/null')) {
                return requested === options.missing
                    ? result(127, '', 'not found')
                    : result(0, `/usr/local/bin/${requested}\n`);
            }
            return result(0);
        }
        if (command[1] === 'container') return result(0);
        throw new Error(`Unexpected Docker command: ${command.join(' ')}`);
    };
}

/**
 * Credential helpers print secrets, so no log driver may keep their output,
 * and they run with no capabilities, network, privilege gain, or image pull.
 */
function expectIsolatedHelper(command: string[]): void {
    expect(command.slice(0, 2)).toEqual(['/usr/bin/docker', 'run']);
    const option = (name: string) => command[command.indexOf(name) + 1];
    expect(command).toContain('--rm');
    expect(command).toContain('--read-only');
    expect(command).toContain('dev.workbenches.managed=true');
    expect(option('--log-driver')).toBe('none');
    expect(option('--cap-drop')).toBe('ALL');
    expect(option('--security-opt')).toBe('no-new-privileges');
    expect(option('--pull')).toBe('never');
    expect(option('--network')).toBe('none');
}

function result(code: number, stdout = '', stderr = ''): DockerCommandResult {
    return { code, stdout, stderr };
}

/**
 * What a `docker run` gives its container, one `NAME=value` per line: each
 * `--env NAME=value` as written, and each `--env NAME` from the CLI's own
 * environment, the way the Docker CLI resolves them.
 */
function containerEnvironmentOf(
    command: string[],
    environment: Record<string, string | undefined> = {}
): string {
    const lines: string[] = [];
    command.forEach((argument, index) => {
        if (argument !== '--env') return;
        const entry = command[index + 1] ?? '';
        if (entry.includes('=')) lines.push(entry);
        else if (environment[entry] !== undefined)
            lines.push(`${entry}=${environment[entry]}`);
    });
    return lines.map((line) => `${line}\n`).join('');
}

async function createFixture(options: {
    image?: string;
    localBuild?: boolean;
    tools?: string[];
    env?: Record<string, { required: boolean }>;
    dockerEngine?: boolean;
}): Promise<{
    root: string;
    packageDirectory: string;
    workbench: ResolvedWorkbench;
}> {
    const root = await mkdtemp(join(tmpdir(), 'workbench-docker-test-'));
    temporaryDirectories.push(root);
    const packageDirectory = join(root, '.workbenches', 'core');
    await mkdir(packageDirectory, { recursive: true });
    const instructionsPath = join(packageDirectory, 'instructions.md');
    const manifestPath = join(packageDirectory, 'workbench.yml');
    await writeFile(instructionsPath, '# Instructions\n');
    if (options.localBuild) {
        await writeFile(
            join(packageDirectory, 'Dockerfile.workbench'),
            'FROM alpine:3.22\n'
        );
    }
    const image = options.localBuild
        ? { build: './Dockerfile.workbench', context: '../..' }
        : options.image;
    const workbench: ResolvedWorkbench = {
        manifestPath,
        packageDirectory,
        repositoryDirectory: root,
        instructionsPath,
        skills: [],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: 'lux-core',
            runner: 'opencode',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: options.tools ?? [],
            mcps: [],
            env: options.env ?? {},
            runtime: 'docker',
            ...(image ? { image } : {}),
            ...(options.dockerEngine
                ? { docker: { engine: { mode: 'host' as const } } }
                : {}),
        },
    };
    await writeFile(manifestPath, Bun.YAML.stringify(workbench.manifest));
    return { root, packageDirectory, workbench };
}

function request(
    fixture: { root: string; packageDirectory: string; workbench: ResolvedWorkbench },
    environment: Record<string, string | undefined> = {}
) {
    return {
        workbench: fixture.workbench,
        workspaceDirectory: fixture.root,
        environment,
        runner: RunnerRegistry.standard()
            .resolve(fixture.workbench.manifest.runner)
            .runtimeContract(),
        assets: [
            { path: fixture.root, access: 'read-write' as const },
            {
                path: fixture.packageDirectory,
                access: 'read-only' as const,
            },
        ],
    };
}

/** A registry whose OpenCode runner declares everything OpenCode does but prepares `prepared`. */
function openCodePreparing(prepared: PreparedRunner): RunnerRegistry {
    const opencode = RunnerRegistry.standard().resolve('opencode');
    const runner = {
        ...opencode,
        runtimeContract: () => opencode.runtimeContract(),
        prepare: async () => prepared,
    };
    return { resolve: () => runner } as unknown as RunnerRegistry;
}

/** An image build, which never launches the runner and so carries no runner contract. */
function buildRequest(fixture: {
    root: string;
    packageDirectory: string;
    workbench: ResolvedWorkbench;
}) {
    const { runner: _runner, ...fields } = request(fixture);
    return { ...fields, purpose: 'build' as const };
}

describe('Docker runtime provider contract', () => {
    new RuntimeProviderContract({
        request: async () => {
            const fixture = await createFixture({
                image: 'ghcr.io/example/lux:0.1.0',
            });
            return request(fixture);
        },
        createProvider: () =>
            new DockerRuntimeProvider({
                host: new NodeHost(),
                findExecutable: () => '/usr/bin/docker',
                command: dockerMock([]),
                spawn: () => ({ exited: Promise.resolve(0), kill() {} }),
                user: () => ({ uid: 501, gid: 20 }),
            }),
    }).register();
});
