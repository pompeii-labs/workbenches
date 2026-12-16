import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OutcomeStore } from '../src/outcomes/store.js';
import type {
    RuntimePrepareRequest,
    RuntimeProvider,
} from '../src/runtimes/contracts.js';

import {
    LocalRuntimeProvider,
    RuntimeError,
    RuntimeRegistry,
    RuntimeSmoke,
} from '../src/runtimes/index.js';
import { LocalRuntime } from '../src/runtimes/local.js';
import type { ResolvedWorkbench } from '../src/types.js';
import { NodeHost } from '../src/workbench/host.js';
import { RuntimeProviderContract } from './runtime-provider-contract.js';

const instructionDirectory = await mkdtemp(join(tmpdir(), 'runtime-instructions-'));
const instructionsPath = join(instructionDirectory, 'instructions.md');
await writeFile(instructionsPath, 'Follow the user task.\n');
afterAll(() => rm(instructionDirectory, { recursive: true, force: true }));

const fixture = workbench();
const request = {
    workbench: fixture,
    workspaceDirectory: instructionDirectory,
    environment: { PATH: '/bin' },
    runner: { executable: 'opencode', standardInput: false },
    assets: [
        { path: '/workspace', access: 'read-write' as const },
        { path: '/repo/.workbenches/core', access: 'read-only' as const },
    ],
};

let cancellationCount = 0;

describe('local runtime provider contract', () => {
    test('registry forwards live repository snapshots and guards collection failures', async () => {
        const native = await new LocalRuntimeProvider({ host: new NodeHost() }).prepare(
            request
        );
        let calls = 0;
        let fail = false;
        native.snapshotRepository = async () => {
            calls++;
            if (fail) throw new Error('Snapshot unavailable');
            return {
                application_state: 'present',
                changesets: [],
                artifacts: [],
                links: [],
                warnings: [],
            };
        };
        const runtime = await new RuntimeRegistry([
            { name: 'local', placement: 'host', prepare: async () => native },
        ])
            .resolve('local')
            .prepare(request);
        try {
            expect(
                await runtime.snapshotRepository?.({} as OutcomeStore)
            ).toMatchObject({ application_state: 'present' });
            fail = true;
            await expect(
                runtime.snapshotRepository?.({} as OutcomeStore)
            ).rejects.toThrow('Snapshot unavailable');
            expect(calls).toBe(2);
        } finally {
            await runtime.cleanup();
        }
    });

    test('bounds shutdown when a native process ignores graceful termination', async () => {
        const child = LocalRuntime.spawn(
            [
                process.execPath,
                '-e',
                'process.on("SIGTERM", () => console.log("ignored")); console.log("ready"); setInterval(() => {}, 1000);',
            ],
            {
                cwd: instructionDirectory,
                env: {},
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
            }
        );
        const reader = child.stdout?.getReader();
        try {
            if (!reader) throw new Error('Fixture process stdout is unavailable');
            expect(new TextDecoder().decode((await reader.read()).value)).toContain(
                'ready'
            );
            const started = Date.now();
            child.kill?.();
            expect(new TextDecoder().decode((await reader.read()).value)).toContain(
                'ignored'
            );
            expect(await child.exited).not.toBe(0);
            expect(Date.now() - started).toBeLessThan(4_000);
        } finally {
            child.kill?.();
            await child.exited;
            reader?.releaseLock();
        }
    }, 6_000);

    new RuntimeProviderContract({
        request,
        createProvider: () =>
            new LocalRuntimeProvider({
                host: new NodeHost(),
                findExecutable: (name) => `/bin/${name}`,
                spawn: () => ({
                    exited: Promise.resolve(0),
                    kill: () => {
                        cancellationCount += 1;
                    },
                }),
            }),
    }).register();

    test("checks the runner contract's executable on the host", async () => {
        const looked: string[] = [];
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => {
                looked.push(name);
                return `/bin/${name}`;
            },
        }).prepare({
            ...request,
            runner: { executable: 'fixture-cli', standardInput: true },
        });
        try {
            expect((await runtime.preflight()).runner).toEqual({
                name: 'opencode',
                path: '/bin/fixture-cli',
            });
            expect(looked).not.toContain('opencode');
        } finally {
            await runtime.cleanup();
        }
    });

    test('uses host paths and records cancellation', async () => {
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
            spawn: () => ({
                exited: Promise.resolve(0),
                kill: () => {
                    cancellationCount += 1;
                },
            }),
        }).prepare(request);
        expect(runtime.pathFor('/workspace/file.ts')).toBe('/workspace/file.ts');
        await runtime.preflight();
        const process = runtime.launch({
            command: ['opencode'],
            cwd: '/workspace',
            env: {},
        });
        const before = cancellationCount;
        runtime.cancel(process);
        expect(cancellationCount).toBe(before + 1);
        await runtime.cleanup();
    });

    test('launches session processes and loopback services on the host', async () => {
        let input: string | undefined;
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
            spawn: (_command, options) => {
                input = options.stdin;
                return {
                    exited: Promise.resolve(0),
                    stdin: { write() {} },
                };
            },
        }).prepare(request);
        await runtime.preflight();
        const process = runtime.launchSession(
            { command: ['pi'], cwd: '/workspace', env: {} },
            { stdin: 'pipe' }
        );
        expect(input).toBe('pipe');
        expect(process.stdin).toBeDefined();

        const service = runtime.launchService((binding) => ({
            command: ['opencode', 'serve', binding.hostname, String(binding.port)],
            cwd: '/workspace',
            env: {},
        }));
        expect(runtime.reservedPorts?.()).toEqual([]);
        await expect(service.resolveUrl('http://127.0.0.1:3123')).resolves.toBe(
            'http://127.0.0.1:3123'
        );
        // A preview may never claim the runner server's own port.
        expect(runtime.reservedPorts?.()).toEqual([3123]);
        await runtime.cleanup();
    });

    test('executes captured commands and hands interactive commands to the terminal', async () => {
        let interactiveCommand: string[] = [];
        let interactiveOptions: Record<string, unknown> = {};
        const provider = new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
            spawn: () => ({
                exited: Promise.resolve(7),
                stdout: new Blob(['runner output']).stream(),
                stderr: new Blob(['runner warning']).stream(),
            }),
            interact: async (command, options) => {
                interactiveCommand = command;
                interactiveOptions = options;
                return 4;
            },
        });
        const runtime = await new RuntimeRegistry([provider])
            .resolve('local')
            .prepare(request);
        const invocation = {
            command: ['opencode', 'auth', 'login'],
            cwd: '/workspace',
            env: { PATH: '/bin' },
        };

        await expect(runtime.execute(invocation)).resolves.toEqual({
            code: 7,
            stdout: 'runner output',
            stderr: 'runner warning',
        });
        await expect(runtime.interact(invocation)).resolves.toBe(4);
        expect(interactiveCommand).toEqual(invocation.command);
        expect(interactiveOptions).toMatchObject({
            cwd: '/workspace',
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit',
        });

        await runtime.cleanup();
        await expect(runtime.execute(invocation)).rejects.toThrow(
            'Runtime has already been cleaned up'
        );
    });

    test('stops a captured command that outlives its limit', async () => {
        let killed = false;
        const exit = Promise.withResolvers<number>();
        const provider = new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
            commandTimeoutMs: 50,
            spawn: () => ({
                exited: exit.promise,
                stdout: new Blob(['partial listing']).stream(),
                stderr: new Blob([]).stream(),
                kill: () => {
                    killed = true;
                    exit.resolve(143);
                },
            }),
        });
        const runtime = await new RuntimeRegistry([provider])
            .resolve('local')
            .prepare(request);

        await expect(
            runtime.execute({
                command: ['opencode', 'auth', 'list'],
                cwd: '/workspace',
                env: { PATH: '/bin' },
            })
        ).resolves.toEqual({
            code: 124,
            stdout: 'partial listing',
            stderr: 'Stopped after 0.05 seconds without finishing',
        });
        expect(killed).toBe(true);
        await runtime.cleanup();
    });

    test('smokes through the selected provider and rejects local images', async () => {
        const registry = RuntimeRegistry.standard({
            findExecutable: (name) => `/bin/${name}`,
        });
        await expect(
            new RuntimeSmoke({
                workbench: fixture,
                workspaceDirectory: instructionDirectory,
                environment: { OPENROUTER_API_KEY: 'fixture-openrouter-key' },
                registry,
            }).check()
        ).resolves.toMatchObject({
            runner: { name: 'opencode', path: '/bin/opencode' },
        });

        const withImage = workbench();
        withImage.manifest.image = 'ghcr.io/example/workbench:latest';
        await expect(
            registry.resolve('local').prepare({ ...request, workbench: withImage })
        ).rejects.toMatchObject({
            runtime: 'local',
            phase: 'prepare',
            message: 'image is not supported with the local runtime',
        });
    });

    for (const runtime of ['e2b', 'daytona']) {
        test(`smoke does not allocate a ${runtime} credential store`, async () => {
            const home = await mkdtemp(join(tmpdir(), 'runtime-smoke-home-'));
            try {
                for (const runner of ['opencode', 'pi', 'claude-code']) {
                    let seen: RuntimePrepareRequest | undefined;
                    const capture: RuntimeProvider = {
                        name: runtime,
                        placement: 'sandbox',
                        prepare: async (request) => {
                            seen = request;
                            throw new Error('captured');
                        },
                    };
                    const target = workbench();
                    target.manifest.runner = runner;
                    target.manifest.runtime = runtime;
                    target.manifest.runtimes = { [runtime]: { class: 'linux' } };
                    await expect(
                        new RuntimeSmoke({
                            workbench: target,
                            workspaceDirectory: '/target',
                            environment: {},
                            registry: new RuntimeRegistry([capture]),
                            home,
                        }).check()
                    ).rejects.toThrow('captured');
                    expect(seen).not.toHaveProperty('credentials');
                }
            } finally {
                await rm(home, { recursive: true, force: true });
            }
        });
    }

    test('rejects launch after cleanup', async () => {
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
        }).prepare(request);
        await runtime.preflight();
        await runtime.cleanup();
        expect(() =>
            runtime.launch({ command: ['opencode'], cwd: '/workspace', env: {} })
        ).toThrow('Runtime has already been cleaned up');
    });

    test('filters ambient secrets while retaining engine-injected repository tool credentials', async () => {
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
        }).prepare({
            ...request,
            repository: { name: 'owner/project', revision: 'fixture', delivery: 'pr' },
            environment: {
                PATH: '/bin',
                GH_TOKEN: 'placeholder-run-token',
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'user.name',
                GIT_CONFIG_VALUE_0: 'Fixture',
                UNDECLARED_SECRET: 'placeholder-unrelated',
            },
        });
        try {
            expect(runtime.environment.GH_TOKEN).toBe('placeholder-run-token');
            expect(runtime.environment.GIT_CONFIG_VALUE_0).toBe('Fixture');
            expect(runtime.environment.UNDECLARED_SECRET).toBeUndefined();
        } finally {
            await runtime.cleanup();
        }
    });

    test('retains worker-injected Git isolation without forwarding the host handoff variables', async () => {
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: (name) => `/bin/${name}`,
        }).prepare({
            ...request,
            environment: {
                HOME: '/member',
                WORKBENCH_CREDENTIAL_ROOT: '/member/.local/share',
                WORKBENCH_FORWARD: JSON.stringify(['GH_HOST']),
                GH_HOST: 'proxy.example',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/member/empty-gitconfig',
                GH_CONFIG_DIR: '/member/gh',
                UNDECLARED_SECRET: 'placeholder-unrelated',
            },
        });
        try {
            expect(runtime.environment.GH_HOST).toBe('proxy.example');
            expect(runtime.environment.GIT_CONFIG_NOSYSTEM).toBe('1');
            expect(runtime.environment.GIT_CONFIG_GLOBAL).toBe(
                '/member/empty-gitconfig'
            );
            expect(runtime.environment.GH_CONFIG_DIR).toBe('/member/gh');
            expect(runtime.environment.WORKBENCH_FORWARD).toBeUndefined();
            expect(runtime.environment.WORKBENCH_CREDENTIAL_ROOT).toBeUndefined();
            expect(runtime.environment.UNDECLARED_SECRET).toBeUndefined();
        } finally {
            await runtime.cleanup();
        }
    });
});

describe('runtime provider registry', () => {
    test('rejects duplicate, blank, and unsupported providers', () => {
        const local = new LocalRuntimeProvider({ host: new NodeHost() });
        expect(() => new RuntimeRegistry([local, local])).toThrow(
            'Duplicate runtime provider: local'
        );
        expect(
            () =>
                new RuntimeRegistry([
                    {
                        name: ' ',
                        placement: 'host',
                        prepare: async () => Promise.reject(),
                    },
                ])
        ).toThrow('Runtime provider name must not be empty');

        const registry = new RuntimeRegistry([local]);
        expect(() => registry.resolve('docker')).toThrow('Unsupported runtime: docker');
        try {
            registry.resolve('docker');
        } catch (error) {
            expect(error).toBeInstanceOf(RuntimeError);
            expect(error).toMatchObject({ runtime: 'docker', phase: 'resolve' });
        }
    });
});

function workbench(): ResolvedWorkbench {
    return {
        manifestPath: '/repo/.workbenches/core/workbench.yml',
        packageDirectory: '/repo/.workbenches/core',
        repositoryDirectory: '/repo',
        instructionsPath,
        skills: [],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: 'fixture-core',
            runner: 'opencode',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'local',
        },
    };
}
