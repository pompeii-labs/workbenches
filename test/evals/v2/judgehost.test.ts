import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { YAML } from 'bun';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import { EvalV2Files } from '../../../src/evals/core/v2/files.js';
import { EvalV2Judge } from '../../../src/evals/core/v2/judge.js';
import { EvalV2Packages } from '../../../src/evals/core/v2/packages.js';
import { EvalV2Plain } from '../../../src/evals/core/v2/plain.js';
import { EvalV2Archive } from '../../../src/evals/v2/archive.js';
import { EvalV2Grading } from '../../../src/evals/v2/grading.js';
import { EvalV2JudgeHost } from '../../../src/evals/v2/judge.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';
import { ActiveModelCatalog } from '../../../src/models/index.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import type { RuntimePrepareRequest } from '../../../src/runtimes/contracts.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { PortableWorkspace } from '../../../src/runtimes/staging/portable.js';
import { NodeHost } from '../../../src/workbench/host.js';
import { Workbench } from '../../../src/workbench/workbench.js';

test('blind fresh sessions can damage only their own copy and retain bounded evidence and records', async () => {
    const cli = await CliFixture.create();
    const runners = RunnerRegistry.standard();
    const staging = new EvalV2Staging(runners);
    const workbench = await Workbench.load(cli.packageDirectory, runners);
    const frozen = await staging.freeze(workbench);
    const packages = new EvalV2Packages(frozen, YAML.stringify, YAML.parse);
    const plain = new EvalV2Plain(
        packages,
        ActiveModelCatalog.current(),
        YAML.stringify
    );
    const setup = {
        runner: workbench.manifest.runner,
        model: workbench.manifest.model.id,
    };
    const source = await plain.build(
        plain.source(setup, 'local', true),
        setup,
        runners.resolve(setup.runner),
        'local',
        {
            provider: 'openai',
            model: 'gpt-5.6-terra',
            connection: 'openai',
        },
        true
    );
    const checks = [
        { id: 'works', judge: 'The finished file works.', optional: false },
    ];
    const entry = {
        name: 'example',
        directory: 'evals/cases/example',
        prompt: 'Change the file.',
        checks,
        timeoutMinutes: 1,
    };
    const finished = await staging.directory();
    const output = await staging.directory();
    const retained = join(cli.root, 'kept');
    await writeFile(join(finished, 'app.txt'), 'finished');
    await writeFile(join(finished, 'added.txt'), 'new file');
    await writeFile(join(finished, '.gitignore'), 'node_modules\n');
    await mkdir(join(finished, 'node_modules'));
    await writeFile(join(finished, 'node_modules/dependency.js'), 'installed');
    await writeFile(join(output, 'handed.txt'), 'author output');
    const archive = new EvalV2Archive(retained);
    const saved = await archive.write('work', finished, output);
    if (!saved.path) throw new Error('Missing archive');
    const originalArchive = await readFile(saved.path);
    const scriptCopies: string[] = [];
    const requests: RuntimePrepareRequest[] = [];
    const provider = new LocalRuntimeProvider({ host: new NodeHost() });
    const dependencies = {
        home: cli.home,
        runners,
        environment: {
            HOME: cli.root,
            WORKBENCH_HOME: cli.home,
            PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
            OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
        },
        runtimes: {
            resolve: () => ({
                name: 'local',
                placement: 'host' as const,
                async prepare(request: RuntimePrepareRequest) {
                    requests.push(request);
                    const runtime = await provider.prepare(request);
                    if (!request.outcome) {
                        const cleanup = runtime.cleanup.bind(runtime);
                        runtime.cleanup = async () => {
                            const copy = join(
                                cli.root,
                                `scriptcopy${scriptCopies.length}`
                            );
                            await new PortableWorkspace().copy(
                                runtime.workspaceDirectory,
                                copy
                            );
                            scriptCopies.push(copy);
                            await cleanup();
                        };
                    }
                    return runtime;
                },
            }),
        },
    };
    const hidden = new EvalV2Files(frozen);
    let sessions = 0;
    const harness = runners.resolve(workbench.manifest.runner);
    const prepare = harness.prepare.bind(harness);
    harness.prepare = async (...args) => {
        const prepared = await prepare(...args);
        prepared.startSession = async (runtime, options) => {
            sessions++;
            const host = options.host;
            if (!host) throw new Error('Missing host');
            return {
                id: `session${sessions}`,
                async prompt(input) {
                    if (typeof input !== 'string') throw new Error('Expected text');
                    const seen = JSON.stringify({
                        input,
                        environment: runtime.environment,
                        cwd: runtime.workspaceDirectory,
                        assets: requests.at(-1)?.assets.map((asset) => asset.path),
                    });
                    for (const word of [
                        'quincequartz',
                        'velvetotter',
                        'author/model',
                        '9.876543',
                    ])
                        expect(seen).not.toContain(word);
                    expect(input).not.toContain('script evidence');
                    expect(
                        await host.requestPermission({
                            id: 'permission',
                            action: 'Execute',
                            resources: [],
                            message: '',
                            allowAlways: false,
                        })
                    ).toBe('reject');
                    expect(
                        await readFile(
                            join(runtime.workspaceDirectory, 'app.txt'),
                            'utf8'
                        )
                    ).toBe('finished');
                    const git = Bun.spawn(['git', 'diff'], {
                        cwd: runtime.workspaceDirectory,
                        env: { PATH: process.env.PATH },
                        stdout: 'pipe',
                        stderr: 'ignore',
                    });
                    const diff = await new Response(git.stdout).text();
                    expect(diff).toContain('+finished');
                    expect(diff).toContain('+new file');
                    expect(diff).toContain('-removed file');
                    expect(diff).not.toContain('installed');
                    expect(
                        await readFile(
                            join(
                                runtime.workspaceDirectory,
                                'node_modules/dependency.js'
                            ),
                            'utf8'
                        )
                    ).toBe('installed');
                    expect(await git.exited).toBe(0);
                    expect(
                        await readFile(runtime.environment.REPLY ?? '', 'utf8')
                    ).toBe('Author reply');
                    expect(
                        await readFile(
                            join(runtime.environment.OUTPUT ?? '', 'handed.txt'),
                            'utf8'
                        )
                    ).toBe('author output');
                    expect(runtime.environment.TMPDIR).not.toStartWith(
                        `${runtime.workspaceDirectory}/`
                    );
                    await writeFile(
                        join(runtime.environment.TMPDIR ?? '', 'script.sh'),
                        '#!/bin/sh\nexit 0\n',
                        { mode: 0o700 }
                    );
                    const command = await runtime.execute({
                        command: [join(runtime.environment.TMPDIR ?? '', 'script.sh')],
                        cwd: runtime.workspaceDirectory,
                        env: runtime.environment,
                    });
                    expect(command.code).toBe(0);
                    await rm(join(runtime.workspaceDirectory, 'app.txt'));
                    await writeFile(
                        join(runtime.workspaceDirectory, 'new.txt'),
                        'judge mutation'
                    );
                    const outbox = runtime.environment.WORKBENCH_OUTPUT_DIR;
                    if (!outbox) throw new Error('Missing outbox');
                    for (let n = 0; n < 22; n++)
                        await writeFile(
                            join(outbox, `shot${n}.png`),
                            'screenshot bytes'
                        );
                    await writeFile(
                        join(outbox, 'huge.png'),
                        new Uint8Array(21 * 1024 * 1024)
                    );
                    await host.recordTool?.({
                        id: 'tool',
                        name: 'browser',
                        input: 'open app',
                        output: 'tool evidence',
                        failed: false,
                    });
                    await host.emit({
                        type: 'usage.updated',
                        data: {
                            input_tokens: 2,
                            output_tokens: 3,
                            ...(sessions % 2 ? { cost_usd: 0.2 } : {}),
                        },
                    });
                    await host.emit({
                        type: 'output.text',
                        data: {
                            text: JSON.stringify({
                                answers: [
                                    {
                                        id: 'works',
                                        answer: sessions % 2 ? 'unclear' : 'yes',
                                        reason: 'Used the result.',
                                        evidence: ['Saw it in the browser.'],
                                    },
                                ],
                            }),
                        },
                    });
                    return { reason: 'completed' };
                },
                async close() {},
                async cancelTurn() {},
            };
        };
        return prepared;
    };
    try {
        for (const name of ['quincequartz', 'velvetotter']) {
            const scripts = await new EvalV2Grading(
                workbench,
                hidden,
                'evals/shared',
                dependencies
            ).grade(
                entry,
                {
                    ...entry,
                    checks: [
                        {
                            id: 'script',
                            run: 'test "$(cat app.txt)" = finished && printf "script evidence\\n" && printf changed > app.txt',
                            optional: false,
                        },
                    ],
                },
                finished
            );
            expect(scripts.passed).toBe(true);
            const result = await new EvalV2Judge(
                new EvalV2JudgeHost(
                    source,
                    {
                        route: {
                            provider: 'openai',
                            nativeProvider: 'openai',
                            nativeModel: 'gpt-5.6-terra',
                            authenticationMethod: 'api',
                        },
                    },
                    'local',
                    dependencies,
                    hidden,
                    'evals/shared',
                    entry,
                    {
                        files: new Map([
                            [
                                'app.txt',
                                {
                                    bytes: new TextEncoder().encode('starting\n'),
                                    mode: 0o644,
                                },
                            ],
                            [
                                'removed.txt',
                                {
                                    bytes: new TextEncoder().encode('removed file\n'),
                                    mode: 0o644,
                                },
                            ],
                        ]),
                        directories: new Map(),
                    },
                    finished,
                    join(retained, name),
                    'Author reply',
                    output
                )
            ).grade(entry.prompt, [], checks);
            expect(result.answers[0]?.answer).toBe('yes');
            expect(result.cost).toBeNull();
            expect(result.input).toBe(4);
            expect(
                result.sessions.flatMap((session) => session.notes ?? []).join('\n')
            ).toContain('Dropped evidence');
            const tools = result.sessions[0]?.toolOutput;
            if (!tools) throw new Error('Missing tool output');
            expect(await readFile(tools, 'utf8')).toContain('tool evidence');
            const evidence = await readdir(join(retained, name, 'evidence'), {
                recursive: true,
                withFileTypes: true,
            });
            expect(evidence.filter((file) => file.isFile()).length).toBe(20);
        }
        expect(await readFile(join(finished, 'app.txt'), 'utf8')).toBe('finished');
        expect(await readFile(saved.path)).toEqual(originalArchive);
        const restored = join(cli.root, 'restored');
        await archive.unpack(saved.path, restored);
        expect(await readFile(join(restored, 'workspace/app.txt'), 'utf8')).toBe(
            'finished'
        );
        expect(scriptCopies).toHaveLength(2);
        for (const copy of scriptCopies)
            expect(await readFile(join(copy, 'app.txt'), 'utf8')).toBe('changed');
    } finally {
        await staging.cleanup();
    }
});
