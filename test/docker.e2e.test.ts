import { afterEach, describe, expect, test } from 'bun:test';
import {
    mkdir,
    mkdtemp,
    readFile,
    readlink,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NativeCredentialFile } from '../src/connections/nativecredentials.js';
import { Connection } from '../src/database/connection.js';
import { EvalCheck } from '../src/evals/check.js';
import { EvalFinishedWorkspace } from '../src/evals/finished.js';
import { EvalGradingRuntime } from '../src/evals/grading.js';
import { EvalWorkspace } from '../src/evals/workspace.js';
import { RunnerRegistry } from '../src/runners/registry.js';
import { InteractiveRun, RunStore, type WorkbenchEvent } from '../src/runs/index.js';
import type { PreparedRuntime } from '../src/runtimes/contracts.js';
import { DockerClient } from '../src/runtimes/docker/client.js';
import { DockerCredentialVolume } from '../src/runtimes/docker/credentials.js';
import {
    DockerManagedContainers,
    DockerRuntimeProvider,
} from '../src/runtimes/docker/index.js';
import { SessionRetention } from '../src/sessions/index.js';
import type { ResolvedWorkbench } from '../src/types.js';
import { NodeHost } from '../src/workbench/host.js';
import { Services } from '../src/workbench/services.js';
import { activateModelCatalogFixture } from './model-catalog-fixture.js';

const temporaryDirectories: string[] = [];
const connections: Connection[] = [];
const dockerTest = process.env.WORKBENCH_DOCKER_E2E === '1' ? test : test.skip;
const dockerSessionTest =
    process.env.WORKBENCH_DOCKER_SESSION_E2E === '1' ? test : test.skip;

afterEach(async () => {
    for (const connection of connections.splice(0)) connection.close();
    await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
});

function openServices(home: string): Services {
    const connection = Connection.open(home);
    connections.push(connection);
    return new Services(home, connection);
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
            await rm(directory, { recursive: true, force: true });
            return;
        } catch (error) {
            if (
                !(error instanceof Error) ||
                !('code' in error) ||
                error.code !== 'EACCES' ||
                attempt === 19
            ) {
                throw error;
            }
            await Bun.sleep(25);
        }
    }
}

describe('Docker runtime end-to-end', () => {
    dockerTest(
        'grades a handed-off workspace and dependency link with noexec tmp',
        async () => {
            activateModelCatalogFixture();
            const fixture = await createFixture();
            const workbench = {
                ...fixture.workbench,
                manifest: {
                    ...fixture.workbench.manifest,
                    runner: 'opencode',
                    image: 'images.workbenches.dev/base/opencode-bun:1.0.0',
                },
            };
            const harness = RunnerRegistry.standard().resolve(
                workbench.manifest.runner
            );
            const provider = new DockerRuntimeProvider({ host: new NodeHost() });
            const attempt = new EvalWorkspace();
            const finished = new EvalFinishedWorkspace();
            const workspace = new EvalWorkspace();
            const grading = new EvalGradingRuntime(provider);
            let source: PreparedRuntime | undefined;
            const before = await workbenchContainers();
            try {
                const starting = await attempt.create();
                await mkdir(join(starting, 'node_modules/.bin'), { recursive: true });
                await mkdir(join(starting, 'node_modules/tool'));
                await writeFile(
                    join(starting, 'node_modules/tool/bin.sh'),
                    '#!/bin/sh\nprintf "tool ran\\n" > tool-ran.txt\n',
                    { mode: 0o755 }
                );
                await symlink(
                    '../tool/bin.sh',
                    join(starting, 'node_modules/.bin/tool')
                );
                source = await provider.prepare({
                    workbench,
                    workspaceDirectory: starting,
                    environment: {},
                    runner: harness.runtimeContract(),
                    assets: [
                        { path: starting, access: 'read-write' },
                        { path: workbench.packageDirectory, access: 'read-only' },
                    ],
                    run: {
                        id: RunStore.createId(),
                        scope: RunStore.scope(fixture.root),
                    },
                });
                await source.preflight();
                const handedOff = await finished.capture(source);
                await source.cleanup();
                const graded = await workspace.createFinished(undefined, handedOff);
                await grading.prepare(
                    workbench,
                    graded,
                    {},
                    harness.runtimeContract(),
                    workspace.baselineDirectory
                );
                const directory = join(fixture.root, 'evals/train/workspace-tool');
                const support = join(directory, 'check-files');
                await mkdir(support, { recursive: true });
                await writeFile(
                    join(directory, 'prompt.md'),
                    'Run the workspace tool.\n'
                );
                await writeFile(join(support, 'expected.txt'), 'tool ran\n');
                const check = join(directory, 'check');
                await writeFile(
                    check,
                    [
                        '#!/bin/sh',
                        'set -eu',
                        'probe=$(mktemp /tmp/workbench-eval-noexec-XXXXXX)',
                        'trap \'rm -f "$probe"\' EXIT HUP INT TERM',
                        'printf \'#!/bin/sh\\nexit 0\\n\' > "$probe"',
                        'chmod 700 "$probe"',
                        'if "$probe" >/dev/null 2>&1; then exit 1; fi',
                        'case "$WORKBENCH_EVAL_RESULT" in "$PWD"/.git/*) ;; *) exit 1 ;; esac',
                        'test -L node_modules/.bin/tool',
                        './node_modules/.bin/tool',
                        'test "$(cat tool-ran.txt)" = "$(cat "$(dirname "$0")/check-files/expected.txt")"',
                        'printf \'{"verdicts":[{"id":"tool","score":1}]}\' > "$WORKBENCH_EVAL_RESULT"',
                        '',
                    ].join('\n'),
                    { mode: 0o755 }
                );
                const grade = await new EvalCheck(grading.runtime).run({
                    name: 'workspace-tool',
                    split: 'train',
                    directory,
                    prompt: 'Run the workspace tool.',
                    check,
                    checkFiles: [support],
                    timeoutMinutes: 1,
                });
                expect(grade.passed).toBe(true);
                expect(grade.verdicts[0]?.id).toBe('tool');
                expect(await readlink(join(graded, 'node_modules/.bin/tool'))).toBe(
                    '../tool/bin.sh'
                );
                expect(await readFile(join(graded, 'tool-ran.txt'), 'utf8')).toBe(
                    'tool ran\n'
                );
            } finally {
                try {
                    await source?.cleanup();
                } finally {
                    try {
                        await grading.cleanup();
                    } finally {
                        await Promise.all([
                            attempt.cleanup(),
                            finished.cleanup(),
                            workspace.cleanup(),
                        ]);
                        await expectWorkbenchContainers(before);
                    }
                }
            }
        },
        5 * 60 * 1000
    );

    dockerTest(
        'provisions Git and GitHub CLI for repository runs without author image setup',
        async () => {
            activateModelCatalogFixture();
            const fixture = await createFixture();
            const runtime = await new DockerRuntimeProvider({
                host: new NodeHost(),
            }).prepare({
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                environment: {},
                runner: {
                    executable: fixture.workbench.manifest.runner,
                    standardInput: false,
                },
                assets: [
                    { path: fixture.root, access: 'read-write' },
                    { path: fixture.packageDirectory, access: 'read-only' },
                ],
                repository: {
                    name: 'example/project',
                    revision: 'main',
                    delivery: 'pr',
                },
            });
            try {
                expect(runtime.preparation?.reference).toStartWith(
                    'workbench-repository-tools:'
                );
                await runtime.preflight();
                const child = runtime.launch({
                    command: ['/bin/sh', '-c', 'git --version && gh --version'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                });
                const [code, stdout, stderr] = await Promise.all([
                    child.exited,
                    child.stdout
                        ? new Response(child.stdout).text()
                        : Promise.resolve(''),
                    child.stderr
                        ? new Response(child.stderr).text()
                        : Promise.resolve(''),
                ]);
                expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
                expect(stdout).toContain('git version');
                expect(stdout).toContain('gh version');
            } finally {
                await runtime.cleanup();
            }
        },
        5 * 60 * 1_000
    );

    dockerTest(
        'removes only a scoped managed container whose run no longer exists',
        async () => {
            const home = await mkdtemp(join(tmpdir(), 'workbench-docker-clean-'));
            temporaryDirectories.push(home);
            const run = { id: RunStore.createId(), scope: RunStore.scope(home) };
            const name = `workbench-${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
            const launched = Bun.spawn(
                [
                    'docker',
                    'run',
                    '--detach',
                    '--name',
                    name,
                    ...DockerManagedContainers.labels(run),
                    'alpine:3.22',
                    'sleep',
                    '30',
                ],
                { stdout: 'pipe', stderr: 'pipe' }
            );
            const [code, stderr] = await Promise.all([
                launched.exited,
                new Response(launched.stderr).text(),
            ]);
            expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
            try {
                const containers = await DockerManagedContainers.connect(run.scope);
                if (!containers) throw new Error('Docker is unavailable');
                const services = openServices(home);
                const retention = new SessionRetention(
                    home,
                    services.runs,
                    services.sessions,
                    services.writer,
                    { containers }
                );

                const review = await retention.review({ before: new Date() });
                expect(review.containers.map((container) => container.name)).toEqual([
                    name,
                ]);
                const result = await retention.apply({ before: new Date() });
                expect(result.removedContainers).toHaveLength(1);
                expect(await dockerContainerExists(name)).toBeFalse();
            } finally {
                await Bun.spawn(['docker', 'container', 'rm', '--force', name], {
                    stdout: 'ignore',
                    stderr: 'ignore',
                }).exited;
            }
        },
        120_000
    );

    dockerTest(
        'merges and removes a provider entry in a throwaway credential volume',
        async () => {
            const executable = Bun.which('docker');
            if (!executable) throw new Error('Docker is unavailable');
            const client = new DockerClient(executable, {}, []);
            // A per-test runner name keeps every real runner volume untouched.
            const runner = `connect-e2e-${crypto.randomUUID().slice(0, 8)}`;
            const volume = new DockerCredentialVolume(
                client,
                'alpine:3.22',
                runner,
                RunnerRegistry.standard().resolve('opencode').runtimeContract(),
                client.user
            );
            const file = NativeCredentialFile.for('opencode');
            try {
                await volume.prepare();
                await file.save(volume, 'anthropic', file.apiKey('fixture-anthropic'));
                await file.save(
                    volume,
                    'openrouter',
                    file.apiKey('fixture-openrouter')
                );
                expect(JSON.parse((await volume.read(file.path)) ?? '')).toEqual({
                    anthropic: { type: 'api', key: 'fixture-anthropic' },
                    openrouter: { type: 'api', key: 'fixture-openrouter' },
                });
                const mode = await client.run([
                    executable,
                    'run',
                    '--rm',
                    ...DockerManagedContainers.helperLabels(),
                    '--network',
                    'none',
                    ...volume.mountArguments(),
                    'alpine:3.22',
                    'stat',
                    '-c',
                    '%a',
                    `/workbench-credentials/${file.path}`,
                ]);
                expect(mode.stdout.trim()).toBe('600');
                expect(await file.remove(volume, 'openrouter')).toBeTrue();
                expect(JSON.parse((await volume.read(file.path)) ?? '')).toEqual({
                    anthropic: { type: 'api', key: 'fixture-anthropic' },
                });
            } finally {
                await client.run([executable, 'volume', 'rm', '--force', volume.name]);
            }
            const remaining = await client.run([
                executable,
                'volume',
                'ls',
                '--quiet',
                '--filter',
                `name=${volume.name}`,
            ]);
            expect(remaining.stdout.trim()).toBe('');
            const helpers = await client.run([
                executable,
                'container',
                'ls',
                '--all',
                '--quiet',
                '--filter',
                `volume=${volume.name}`,
            ]);
            expect(helpers.stdout.trim()).toBe('');
        },
        120_000
    );

    dockerTest(
        'enforces workspace, package, root, temporary home, and host-user policy',
        async () => {
            const fixture = await createFixture();
            const api = await mkdtemp(join(tmpdir(), 'workbench-docker-api-'));
            const schemas = await mkdtemp(join(tmpdir(), 'workbench-docker-schemas-'));
            temporaryDirectories.push(api, schemas);
            await writeFile(join(schemas, 'schema.txt'), 'schema-input\n');
            const runtime = await new DockerRuntimeProvider({
                host: new NodeHost(),
            }).prepare({
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                environment: {},
                runner: {
                    executable: fixture.workbench.manifest.runner,
                    standardInput: false,
                },
                assets: [
                    { path: fixture.root, access: 'read-write' },
                    { path: fixture.packageDirectory, access: 'read-only' },
                    { path: api, access: 'read-write', workspace: 'api' },
                    {
                        path: schemas,
                        access: 'read-only',
                        workspace: 'schemas',
                    },
                ],
            });
            try {
                await runtime.preflight();
                const child = runtime.launch({
                    command: [
                        '/bin/sh',
                        '-c',
                        [
                            'set -eu',
                            'printf "workspace-write\\n" > /workspace/docker-e2e-output',
                            "if sh -c 'printf package-write > /workbench/must-not-write' 2>/dev/null; then exit 41; fi",
                            "if sh -c 'printf package-alias-write > /workspace/.workbenches/core/must-not-write' 2>/dev/null; then exit 44; fi",
                            "if sh -c 'printf root-write > /must-not-write' 2>/dev/null; then exit 42; fi",
                            'test "$WORKBENCH_WORKSPACE_API" = /workspaces/api',
                            'test "$WORKBENCH_WORKSPACE_SCHEMAS" = /workspaces/schemas',
                            'printf "api-write\n" > "$WORKBENCH_WORKSPACE_API/output.txt"',
                            'test "$(cat "$WORKBENCH_WORKSPACE_SCHEMAS/schema.txt")" = schema-input',
                            "if sh -c 'printf schema-write > /workspaces/schemas/must-not-write' 2>/dev/null; then exit 43; fi",
                            'mkdir -p "$HOME"',
                            'test -w "$HOME"',
                            'printf "%s:%s\\n" "$(id -u)" "$(id -g)"',
                        ].join('\n'),
                    ],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                });
                const [code, stdout, stderr] = await Promise.all([
                    child.exited,
                    child.stdout
                        ? new Response(child.stdout).text()
                        : Promise.resolve(''),
                    child.stderr
                        ? new Response(child.stderr).text()
                        : Promise.resolve(''),
                ]);

                expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
                expect(
                    await readFile(join(fixture.root, 'docker-e2e-output'), 'utf8')
                ).toBe('workspace-write\n');
                expect(await readFile(join(api, 'output.txt'), 'utf8')).toBe(
                    'api-write\n'
                );
                await expect(stat(join(schemas, 'must-not-write'))).rejects.toThrow();
                await expect(
                    stat(join(fixture.packageDirectory, 'must-not-write'))
                ).rejects.toThrow();
                if (
                    typeof process.getuid === 'function' &&
                    typeof process.getgid === 'function'
                ) {
                    expect(stdout.trim()).toBe(
                        `${process.getuid()}:${process.getgid()}`
                    );
                }
            } finally {
                await runtime.cleanup();
            }
        },
        120_000
    );

    dockerTest(
        'allows explicitly authorized nested Docker with host-visible workspace paths',
        async () => {
            const fixture = await createFixture({ hostDocker: true });
            const sibling = await mkdtemp(
                join(tmpdir(), 'workbench-docker-host-sibling-')
            );
            temporaryDirectories.push(sibling);
            await writeFile(join(fixture.root, 'primary-input'), 'primary\n');
            await writeFile(join(sibling, 'sibling-input'), 'sibling\n');
            const runtime = await new DockerRuntimeProvider({
                host: new NodeHost(),
            }).prepare({
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                environment: {},
                runner: {
                    executable: fixture.workbench.manifest.runner,
                    standardInput: false,
                },
                authorizations: { hostDocker: true },
                assets: [
                    { path: fixture.root, access: 'read-write' },
                    { path: fixture.packageDirectory, access: 'read-only' },
                    {
                        path: sibling,
                        access: 'read-only',
                        workspace: 'sibling',
                    },
                ],
            });
            try {
                await runtime.preflight();
                expect(runtime.workspaceDirectory).toBe(fixture.root);
                expect(runtime.workspaces).toEqual([
                    { name: 'sibling', path: sibling, access: 'read-only' },
                ]);
                const child = runtime.launch({
                    command: [
                        '/bin/sh',
                        '-c',
                        [
                            'set -eu',
                            'test "$(docker run --rm --volume "$PWD:/primary:ro" alpine:3.22 cat /primary/primary-input)" = primary',
                            'test "$(docker run --rm --volume "$WORKBENCH_WORKSPACE_SIBLING:/sibling:ro" alpine:3.22 cat /sibling/sibling-input)" = sibling',
                        ].join('\n'),
                    ],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                });
                const [code, stderr] = await Promise.all([
                    child.exited,
                    child.stderr
                        ? new Response(child.stderr).text()
                        : Promise.resolve(''),
                ]);
                expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
            } finally {
                await runtime.cleanup();
            }
        },
        120_000
    );

    dockerTest(
        'cleans up cancelled and failed session containers',
        async () => {
            const fixture = await createFixture();
            const before = await workbenchContainers();

            const cancelledRuntime = await new DockerRuntimeProvider({
                host: new NodeHost(),
            }).prepare({
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                environment: {},
                runner: {
                    executable: fixture.workbench.manifest.runner,
                    standardInput: false,
                },
                assets: [
                    { path: fixture.root, access: 'read-write' },
                    { path: fixture.packageDirectory, access: 'read-only' },
                ],
            });
            await cancelledRuntime.preflight();
            const cancelled = cancelledRuntime.launchSession(
                {
                    command: ['/bin/sh', '-c', 'sleep 30'],
                    cwd: cancelledRuntime.workspaceDirectory,
                    env: cancelledRuntime.environment,
                },
                { stdin: 'pipe' }
            );
            await waitForAdditionalContainer(before);
            cancelledRuntime.cancel(cancelled);
            await cancelledRuntime.cleanup();
            await expectWorkbenchContainers(before);

            const failedRuntime = await new DockerRuntimeProvider({
                host: new NodeHost(),
            }).prepare({
                workbench: fixture.workbench,
                workspaceDirectory: fixture.root,
                environment: {},
                runner: {
                    executable: fixture.workbench.manifest.runner,
                    standardInput: false,
                },
                assets: [
                    { path: fixture.root, access: 'read-write' },
                    { path: fixture.packageDirectory, access: 'read-only' },
                ],
            });
            await failedRuntime.preflight();
            const failed = failedRuntime.launchSession(
                {
                    command: ['/bin/sh', '-c', 'exit 23'],
                    cwd: failedRuntime.workspaceDirectory,
                    env: failedRuntime.environment,
                },
                { stdin: 'ignore' }
            );
            expect(await failed.exited).toBe(23);
            await failedRuntime.cleanup();
            await expectWorkbenchContainers(before);
        },
        120_000
    );
});

describe('Docker interactive sessions end-to-end', () => {
    for (const runner of ['opencode', 'pi'] as const) {
        dockerSessionTest(
            `preserves and resumes a real ${runner} session without orphaning its container`,
            async () => {
                const fixture = await createSessionFixture(runner);
                const nativeDirectory = await mkdtemp(
                    join(tmpdir(), `workbench-${runner}-session-`)
                );
                temporaryDirectories.push(nativeDirectory);
                const before = await workbenchContainers();
                const sessionContext = {
                    id: `wb_docker_${runner}_e2e`,
                    directory: nativeDirectory,
                };
                const firstEvents: WorkbenchEvent[] = [];
                const first = await InteractiveRun.start({
                    resolved: {
                        workbench: fixture.workbench,
                        workspaceDirectory: fixture.root,
                        cleanup: async () => {},
                    },
                    session: sessionContext,
                    onEvent: (event) => void firstEvents.push(event),
                });
                await first.send(
                    'Remember the codeword topaz. Reply with exactly: remembered'
                );
                await first.send(
                    'Reply with exactly the codeword I asked you to remember.'
                );
                const nativeSessionId = first.runnerSessionId;
                expect(nativeSessionId).toBeString();
                expect(outputText(firstEvents)).toContain('topaz');
                await first.close();

                const resumedEvents: WorkbenchEvent[] = [];
                const resumed = await InteractiveRun.start({
                    resolved: {
                        workbench: fixture.workbench,
                        workspaceDirectory: fixture.root,
                        cleanup: async () => {},
                    },
                    session: {
                        ...sessionContext,
                        nativeSessionId: nativeSessionId as string,
                    },
                    onEvent: (event) => void resumedEvents.push(event),
                });
                await resumed.send(
                    'Reply with exactly the codeword from the prior process.'
                );
                expect(outputText(resumedEvents)).toContain('topaz');
                await resumed.close();

                expect(await workbenchContainers()).toEqual(before);
            },
            300_000
        );
    }
});

async function createFixture(options: { hostDocker?: boolean } = {}): Promise<{
    root: string;
    packageDirectory: string;
    workbench: ResolvedWorkbench;
}> {
    const root = await mkdtemp(join(tmpdir(), 'workbench-docker-e2e-'));
    temporaryDirectories.push(root);
    const packageDirectory = join(root, '.workbenches', 'core');
    await mkdir(packageDirectory, { recursive: true });
    const instructionsPath = join(packageDirectory, 'instructions.md');
    const manifestPath = join(packageDirectory, 'workbench.yml');
    await writeFile(instructionsPath, '# Docker runtime probe\n');
    const workbench: ResolvedWorkbench = {
        manifestPath,
        packageDirectory,
        repositoryDirectory: root,
        instructionsPath,
        skills: [],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: 'docker-runtime-probe',
            runner: 'sh',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'docker',
            image: options.hostDocker ? 'docker:28-cli' : 'alpine:3.22',
            ...(options.hostDocker
                ? { docker: { engine: { mode: 'host' as const } } }
                : {}),
        },
    };
    await writeFile(manifestPath, Bun.YAML.stringify(workbench.manifest));
    return { root, packageDirectory, workbench };
}

async function createSessionFixture(runner: 'opencode' | 'pi'): Promise<{
    root: string;
    packageDirectory: string;
    workbench: ResolvedWorkbench;
}> {
    const root = await mkdtemp(join(tmpdir(), `workbench-${runner}-e2e-`));
    temporaryDirectories.push(root);
    const packageDirectory = join(root, '.workbenches', runner);
    await mkdir(packageDirectory, { recursive: true });
    const instructionsPath = join(packageDirectory, 'instructions.md');
    const manifestPath = join(packageDirectory, 'workbench.yml');
    const dockerfile = join(packageDirectory, 'Dockerfile.workbench');
    await writeFile(
        instructionsPath,
        '# Session probe\n\nFollow exact response-format instructions and remember facts across turns.\n'
    );
    await writeFile(
        dockerfile,
        runner === 'opencode'
            ? [
                  'FROM oven/bun:1.4.3',
                  'RUN bun add --global opencode-ai@1.18.28 \\',
                  '    && install -m 0755 "$(readlink -f "$(command -v opencode)")" /usr/local/bin/opencode.runtime \\',
                  '    && rm /usr/local/bin/opencode \\',
                  '    && mv /usr/local/bin/opencode.runtime /usr/local/bin/opencode',
                  '',
              ].join('\n')
            : [
                  'FROM node:22-bookworm-slim',
                  'RUN npm install --global @earendil-works/pi-coding-agent@0.84.3',
                  '',
              ].join('\n')
    );
    const workbench: ResolvedWorkbench = {
        manifestPath,
        packageDirectory,
        repositoryDirectory: root,
        instructionsPath,
        skills: [],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: `docker-${runner}-session-probe`,
            runner,
            model: {
                id: 'openai/gpt-5.4-mini',
                routes: [{ provider: 'openrouter' }],
            },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'docker',
            image: {
                build: './Dockerfile.workbench',
                context: '.',
            },
        },
    };
    await writeFile(manifestPath, Bun.YAML.stringify(workbench.manifest));
    return { root, packageDirectory, workbench };
}

function outputText(events: WorkbenchEvent[]): string {
    return events
        .filter((event) => event.type === 'output.text')
        .map((event) =>
            typeof event.data === 'object' && event.data
                ? String(Reflect.get(event.data, 'text') ?? '')
                : ''
        )
        .join('');
}

async function workbenchContainers(): Promise<string[]> {
    const process = Bun.spawn(
        [
            'docker',
            'ps',
            '--all',
            '--filter',
            'name=workbench-',
            '--format',
            '{{.Names}}',
        ],
        { stdout: 'pipe', stderr: 'pipe' }
    );
    const [code, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`Failed to inspect Docker containers: ${stderr}`);
    return stdout.split(/\r?\n/).filter(Boolean).toSorted();
}

async function waitForAdditionalContainer(before: string[]): Promise<void> {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        if ((await workbenchContainers()).some((name) => !before.includes(name))) {
            return;
        }
        await Bun.sleep(25);
    }
    throw new Error('Docker session container did not start');
}

async function expectWorkbenchContainers(expected: string[]): Promise<void> {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        const actual = await workbenchContainers();
        if (JSON.stringify(actual) === JSON.stringify(expected)) return;
        await Bun.sleep(25);
    }
    expect(await workbenchContainers()).toEqual(expected);
}

async function dockerContainerExists(name: string): Promise<boolean> {
    return (
        (await Bun.spawn(['docker', 'container', 'inspect', name], {
            stdout: 'ignore',
            stderr: 'ignore',
        }).exited) === 0
    );
}
