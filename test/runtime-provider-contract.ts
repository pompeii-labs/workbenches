import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import {
    lstat,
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
import { promisify } from 'node:util';
import { Connection } from '../src/database/connection.js';
import { EvalPlainImage } from '../src/evals/core/plainimage.js';
import { EvalFinishedWorkspace } from '../src/evals/finished.js';
import { EvalGradingRuntime } from '../src/evals/grading.js';
import { EvalWorkspace } from '../src/evals/workspace.js';
import { RunnerRegistry } from '../src/runners/index.js';
import {
    type RuntimePrepareRequest,
    type RuntimeProvider,
    RuntimeRegistry,
} from '../src/runtimes/index.js';
import { ExecutionPackage } from '../src/workbench/executionpackage.js';
import { Workbench } from '../src/workbench/index.js';
import { Services } from '../src/workbench/services.js';

interface RuntimeProviderContractOptions {
    workspaceCapture?: boolean;
    createProvider: () => RuntimeProvider;
    request:
        | RuntimePrepareRequest
        | (() => RuntimePrepareRequest | Promise<RuntimePrepareRequest>);
    /** Rewrites the fixture manifest for a provider that needs a spec 1 entry. */
    manifest?: (base: Record<string, unknown>) => Record<string, unknown>;
}

export class RuntimeProviderContract {
    constructor(private readonly options: RuntimeProviderContractOptions) {}

    register(): void {
        const options = this.options;
        runtimeProviderContract(options);
        test('prepares the plain platform image with the provider machine requirements', async () => {
            const template = await resolveRequest(options.request);
            const provider = options.createProvider();
            const workbench = new EvalPlainImage(template.workbench).apply(
                template.workbench
            );
            const runtime = await provider.prepare({ ...template, workbench });
            try {
                expect(runtime.name).toBe(provider.name);
                await runtime.preflight();
                expect(workbench.manifest.requirements).toEqual(
                    template.workbench.manifest.requirements
                );
            } finally {
                await runtime.cleanup();
            }
        });
        test('hands off dependencies and contained links on disk for local and Docker workspaces', async () => {
            const root = await mkdtemp(join(tmpdir(), 'workbench-workspace-handoff-'));
            const finishedWorkspace = new EvalFinishedWorkspace();
            const gradingWorkspace = new EvalWorkspace();
            let grading: EvalGradingRuntime | undefined;
            let runtime: Awaited<ReturnType<RuntimeProvider['prepare']>> | undefined;
            try {
                const provider = options.createProvider();
                const workspace = join(root, 'workspace');
                await mkdir(join(workspace, '.git'), { recursive: true });
                await mkdir(join(workspace, 'ignored'));
                await mkdir(join(workspace, 'node_modules/.bin'), { recursive: true });
                await mkdir(join(workspace, 'node_modules/tool'));
                await writeFile(
                    join(workspace, 'node_modules/tool/bin.js'),
                    'installed tool'
                );
                await symlink(
                    '../tool/bin.js',
                    join(workspace, 'node_modules/.bin/tool')
                );
                await writeFile(join(workspace, '.git', 'config'), 'agent metadata');
                await writeFile(
                    join(workspace, '.gitignore'),
                    'ignored/\nnode_modules/\n'
                );
                await writeFile(
                    join(workspace, 'ignored', 'finished.txt'),
                    'finished bytes',
                    { mode: 0o755 }
                );
                const template = await resolveRequest(options.request);
                runtime = await new RuntimeRegistry([provider])
                    .resolve(provider.name)
                    .prepare({
                        ...template,
                        workspaceDirectory: workspace,
                        assets: [
                            { path: workspace, access: 'read-write' },
                            {
                                path: template.workbench.packageDirectory,
                                access: 'read-only',
                            },
                        ],
                    });
                await runtime.preflight();
                if (!runtime.captureWorkspace)
                    throw new Error('Missing workspace hand-off');
                const capture = runtime.captureWorkspace.bind(runtime);
                const captured = await finishedWorkspace.capture({
                    async captureWorkspace(directory) {
                        const entries = await capture(directory);
                        expect(entries).toBeUndefined();
                        return entries;
                    },
                });
                expect(
                    await readFile(join(captured, 'ignored/finished.txt'), 'utf8')
                ).toBe('finished bytes');
                expect(
                    (await stat(join(captured, 'ignored/finished.txt'))).mode & 0o111
                ).toBe(0o111);
                expect(
                    await stat(join(captured, '.git')).catch(() => undefined)
                ).toBeUndefined();
                expect(
                    (
                        await lstat(join(captured, 'node_modules/.bin/tool'))
                    ).isSymbolicLink()
                ).toBe(true);
                expect(await readlink(join(captured, 'node_modules/.bin/tool'))).toBe(
                    '../tool/bin.js'
                );
                expect(
                    await readFile(join(captured, 'node_modules/.bin/tool'), 'utf8')
                ).toBe('installed tool');
                grading = new EvalGradingRuntime(provider);
                const graded = await gradingWorkspace.createFinished(
                    undefined,
                    captured
                );
                await grading.prepare(
                    template.workbench,
                    graded,
                    template.environment,
                    RunnerRegistry.standard()
                        .resolve(template.workbench.manifest.runner)
                        .runtimeContract(),
                    gradingWorkspace.baselineDirectory
                );
                for (const link of ['/outside', '../../outside']) {
                    await symlink(link, join(workspace, 'leaving'));
                    const partial = new EvalFinishedWorkspace();
                    try {
                        const copy = await partial.capture(runtime);
                        expect(partial.omitted).toEqual(['leaving']);
                        expect(
                            await lstat(join(copy, 'leaving')).catch(() => undefined)
                        ).toBeUndefined();
                        expect(
                            await readFile(join(copy, 'ignored/finished.txt'), 'utf8')
                        ).toBe('finished bytes');
                    } finally {
                        await partial.cleanup();
                        await rm(join(workspace, 'leaving'));
                    }
                }
                await promisify(execFile)('mkfifo', [join(workspace, 'fifo')]);
                const failed = new EvalFinishedWorkspace();
                try {
                    await expect(failed.capture(runtime)).rejects.toThrow('fifo');
                } finally {
                    await failed.cleanup();
                }
            } finally {
                try {
                    try {
                        await grading?.cleanup();
                    } finally {
                        await runtime?.cleanup();
                    }
                } finally {
                    await Promise.all([
                        gradingWorkspace.cleanup(),
                        finishedWorkspace.cleanup(),
                        rm(root, { recursive: true, force: true }),
                    ]);
                }
                expect(await stat(root).catch(() => undefined)).toBeUndefined();
            }
        });
        test('stages and releases late grading files with the provider transfer mechanism', async () => {
            const root = await mkdtemp(join(tmpdir(), 'workbench-late-grading-'));
            const bundle = join(root, 'bundle');
            const workspace = join(root, 'workspace');
            const provider = options.createProvider();
            let runtime: Awaited<ReturnType<RuntimeProvider['prepare']>> | undefined;
            try {
                await mkdir(join(workspace, '.git'), { recursive: true });
                await mkdir(join(bundle, 'check-files', 'node_modules'), {
                    recursive: true,
                });
                await writeFile(join(bundle, 'check'), '#!/bin/sh\nexit 0\n', {
                    mode: 0o700,
                });
                await writeFile(
                    join(bundle, 'check-files/node_modules/helper.txt'),
                    'hidden helper'
                );
                const template = await resolveRequest(options.request);
                runtime = await new RuntimeRegistry([provider])
                    .resolve(provider.name)
                    .prepare({
                        ...template,
                        workspaceDirectory: workspace,
                        assets: [
                            { path: workspace, access: 'read-write' },
                            {
                                path: template.workbench.packageDirectory,
                                access: 'read-only',
                            },
                        ],
                    });
                await runtime.preflight();
                if (!runtime.stageFiles)
                    throw new Error('Missing runtime file staging');
                const staged = await runtime.stageFiles(bundle);
                expect(staged.directory).toStartWith(
                    `${runtime.workspaceDirectory}/.git/workbench-grading-`
                );
                if (provider.placement === 'host')
                    expect(
                        await readFile(
                            join(
                                staged.directory,
                                'check-files/node_modules/helper.txt'
                            ),
                            'utf8'
                        )
                    ).toBe('hidden helper');
                await staged.cleanup();
                await staged.cleanup();
            } finally {
                try {
                    await runtime?.cleanup();
                } finally {
                    await rm(root, { recursive: true, force: true });
                }
            }
        });
        test('stages a run package without authoring eval material', async () => {
            const root = await mkdtemp(join(tmpdir(), 'workbench-eval-staging-'));
            const executionPackage = new ExecutionPackage();
            let runtime: Awaited<ReturnType<RuntimeProvider['prepare']>> | undefined;
            try {
                const template = await resolveRequest(options.request);
                const source = join(root, 'package');
                await mkdir(join(source, 'evals'), { recursive: true });
                await writeFile(join(source, 'instructions.md'), 'Public instructions');
                await writeFile(join(source, 'workbench.yml'), 'package fixture');
                await writeFile(join(source, 'evals', 'eval.yml'), 'spec: 1\n');
                await writeFile(
                    join(source, 'evals', 'private-check'),
                    'CHECK_MUST_NOT_REACH_AGENT'
                );
                const staged = await executionPackage.stage({
                    ...template.workbench,
                    packageDirectory: source,
                    manifestPath: join(source, 'workbench.yml'),
                    instructionsPath: join(source, 'instructions.md'),
                    skills: [],
                });
                expect(
                    await stat(join(staged.packageDirectory, 'evals')).catch(
                        () => undefined
                    )
                ).toBeUndefined();
                expect(
                    await readFile(join(source, 'evals', 'private-check'), 'utf8')
                ).toBe('CHECK_MUST_NOT_REACH_AGENT');
                const candidate = options.createProvider();
                runtime = await candidate.prepare({
                    ...template,
                    workbench: staged,
                    assets: [
                        { path: template.workspaceDirectory, access: 'read-write' },
                        { path: staged.packageDirectory, access: 'read-only' },
                    ],
                });
                expect(runtime.workbench.packageDirectory).toBe(
                    runtime.pathFor(staged.packageDirectory)
                );
                await runtime.preflight();
            } finally {
                try {
                    await runtime?.cleanup();
                } finally {
                    await executionPackage.cleanup();
                    await rm(root, { recursive: true, force: true });
                }
            }
        });
    }
}

export function runtimeProviderContract(options: RuntimeProviderContractOptions): void {
    test('reconstructs a session-owned package after source deletion with a fake transport', async () => {
        const root = await mkdtemp(join(tmpdir(), 'runtime-pin-'));
        const source = join(root, 'source', '.workbenches', 'core');
        const workspace = join(root, 'workspace');
        const home = join(root, 'home');
        const template = await resolveRequest(options.request);
        const candidate = options.createProvider();
        let connection: Connection | undefined;
        try {
            await mkdir(source, { recursive: true });
            await mkdir(workspace);
            await writeFile(
                join(source, 'instructions.md'),
                'Pinned runtime instructions'
            );
            await writeFile(
                join(source, 'workbench.yml'),
                Bun.YAML.stringify(
                    (options.manifest ?? ((base) => base))({
                        spec: 0,
                        version: '0.1.0',
                        name: 'pinned-core',
                        runner: 'opencode',
                        model: { id: 'openai/gpt-5.6-terra' },
                        instructions: './instructions.md',
                        skills: [],
                        tools: [],
                        mcps: [],
                        env: {},
                        runtime: candidate.name,
                        ...(candidate.name === 'local'
                            ? {}
                            : { image: 'ghcr.io/example/core:1.0.0' }),
                    })
                )
            );
            connection = Connection.open(home);
            const services = new Services(home, connection);
            const run = await services.dispatcher.prepare({
                resolved: {
                    workbench: await Workbench.load(source, RunnerRegistry.standard()),
                    workspaceDirectory: workspace,
                    source: 'local',
                    cleanup: async () => {},
                },
                mode: 'interactive',
            });
            await services.sessions.update(run.id, {
                native_session_id: 'native-fixture',
            });
            await rm(source, { recursive: true });
            const { resolved } = await services.resolver.resolve(run.id);
            const pinned = resolved.workbench;
            expect(await readFile(pinned.instructionsPath, 'utf8')).toBe(
                'Pinned runtime instructions'
            );
            const runtime = await new RuntimeRegistry([candidate])
                .resolve(candidate.name)
                .prepare({
                    ...template,
                    workbench: pinned,
                    workspaceDirectory: workspace,
                    assets: [
                        { path: workspace, access: 'read-write' },
                        { path: pinned.packageDirectory, access: 'read-only' },
                    ],
                });
            try {
                expect(runtime.pathFor(pinned.packageDirectory)).toBe(
                    runtime.workbench.packageDirectory
                );
                expect(runtime.pathFor(pinned.instructionsPath)).toBe(
                    runtime.workbench.instructionsPath
                );
                expect(runtime.workbench.manifest.name).toBe('pinned-core');
                if (!options.manifest) {
                    expect(runtime.workbench.manifest.runtime).toBe(candidate.name);
                }
                await runtime.preflight();
            } finally {
                await runtime.cleanup();
            }
        } finally {
            connection?.close();
            await rm(root, { recursive: true, force: true });
        }
    });

    test('prepares repeatedly without changing its runtime-visible layout', async () => {
        const request = await resolveRequest(options.request);
        const candidate = options.createProvider();
        const provider = new RuntimeRegistry([candidate]).resolve(candidate.name);
        const first = await provider.prepare(request);
        const second = await provider.prepare(request);
        try {
            expect(first.name).toBe(provider.name);
            expect(second.name).toBe(provider.name);
            if (provider.placement === 'sandbox') {
                if (options.workspaceCapture) {
                    expect(first.captureWorkspace).toBeFunction();
                    expect(second.captureWorkspace).toBeFunction();
                } else {
                    expect(first.captureWorkspace).toBeUndefined();
                }
                expect(first.stageFiles).toBeUndefined();
            }
            expect(first.workspaceDirectory).toBe(second.workspaceDirectory);
            for (const asset of request.assets) {
                expect(first.pathFor(asset.path)).toBe(second.pathFor(asset.path));
            }
        } finally {
            await first.cleanup();
            await first.cleanup();
            await second.cleanup();
            await second.cleanup();
        }
    });

    test('requires successful preflight before launch', async () => {
        const request = await resolveRequest(options.request);
        const candidate = options.createProvider();
        const runtime = await new RuntimeRegistry([candidate])
            .resolve(candidate.name)
            .prepare(request);
        try {
            expect(() =>
                runtime.launch({
                    command: ['runner'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                })
            ).toThrow('Runtime preflight must succeed before launch');
            await runtime.preflight();
            expect(
                runtime.launch({
                    command: ['runner'],
                    cwd: runtime.workspaceDirectory,
                    env: runtime.environment,
                })
            ).toBeDefined();
        } finally {
            await runtime.cleanup();
        }
    });

    test('cancels a launched process and makes cleanup idempotent', async () => {
        const request = await resolveRequest(options.request);
        const candidate = options.createProvider();
        const runtime = await new RuntimeRegistry([candidate])
            .resolve(candidate.name)
            .prepare(request);
        await runtime.preflight();
        const process = runtime.launch({
            command: ['runner'],
            cwd: runtime.workspaceDirectory,
            env: runtime.environment,
        });
        runtime.cancel(process);
        await runtime.cleanup();
        await runtime.cleanup();
        await expect(runtime.preflight()).rejects.toThrow(
            'Runtime has already been cleaned up'
        );
    });
}

function resolveRequest(
    request:
        | RuntimePrepareRequest
        | (() => RuntimePrepareRequest | Promise<RuntimePrepareRequest>)
): RuntimePrepareRequest | Promise<RuntimePrepareRequest> {
    return typeof request === 'function' ? request() : request;
}
