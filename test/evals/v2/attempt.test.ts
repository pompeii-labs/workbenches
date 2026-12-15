import { expect, test } from 'bun:test';
import {
    mkdir,
    readFile,
    readlink,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { YAML } from 'bun';
import { CliFixture } from '../../../src/evals/cli.fixture.js';
import type { EvalV2Case } from '../../../src/evals/core/v2/contracts.js';
import { EvalV2Packages } from '../../../src/evals/core/v2/packages.js';
import type { EvalV2BuiltSetup } from '../../../src/evals/core/v2/planner.js';
import { EvalV2Scripts } from '../../../src/evals/core/v2/scripts.js';
import type { EvalV2Tree } from '../../../src/evals/core/v2/starting.js';
import { EvalV2Archive } from '../../../src/evals/v2/archive.js';
import { EvalV2Attempt } from '../../../src/evals/v2/attempt.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import type { RunnerSessionHost } from '../../../src/runners/session.js';
import type { RuntimePrepareRequest } from '../../../src/runtimes/contracts.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { NodeHost } from '../../../src/workbench/host.js';
import { Workbench } from '../../../src/workbench/workbench.js';

type Action = (
    directory: string,
    prompt: string,
    host: RunnerSessionHost,
    outbox: string
) => Promise<void>;

async function fixture(action: Action, cleanupFailure = false) {
    const cli = await CliFixture.create();
    const runners = RunnerRegistry.standard();
    const workbench = await Workbench.load(cli.packageDirectory, runners);
    const staging = new EvalV2Staging(runners);
    const source = new EvalV2Packages(
        await staging.freeze(workbench),
        YAML.stringify,
        YAML.parse
    ).self;
    const setup: EvalV2BuiltSetup = {
        name: 'next',
        package: source,
        source: { kind: 'self', reference: 'self' },
        swaps: {},
        record: {
            kind: 'self',
            reference: 'self',
            swaps: {},
            digest: 'example',
            runner: workbench.manifest.runner,
            model: workbench.manifest.model.id,
            route: {
                provider: 'openai',
                nativeProvider: 'openai',
                nativeModel: 'gpt-5.6-terra',
                authenticationMethod: 'api',
            },
        },
    };
    const harness = runners.resolve(workbench.manifest.runner);
    const prepare = harness.prepare.bind(harness);
    let sessions = 0;
    let closes = 0;
    let cancels = 0;
    const sessionsPerRuntime = new Set<string>();
    harness.prepare = async (...args) => {
        const runner = await prepare(...args);
        runner.startSession = async (runtime, options) => {
            sessions++;
            expect(sessionsPerRuntime.has(runtime.workspaceDirectory)).toBe(false);
            sessionsPerRuntime.add(runtime.workspaceDirectory);
            expect(runtime.environment.GH_TOKEN).toBeUndefined();
            expect(runtime.environment.GITHUB_TOKEN).toBeUndefined();
            expect(options.session).toBeUndefined();
            const host = options.host;
            if (!host) throw new Error('Missing session host');
            return {
                id: `session${sessions}`,
                async prompt(input) {
                    if (typeof input !== 'string') throw new Error('Expected text');
                    const outbox = runtime.environment.WORKBENCH_OUTPUT_DIR;
                    if (!outbox) throw new Error('Missing attempt outbox');
                    await action(runtime.workspaceDirectory, input, host, outbox);
                    return { reason: 'completed' };
                },
                async cancelTurn() {
                    cancels++;
                },
                async close() {
                    closes++;
                },
            };
        };
        return runner;
    };
    const provider = new LocalRuntimeProvider({ host: new NodeHost() });
    const requests: RuntimePrepareRequest[] = [];
    const entry: EvalV2Case = {
        name: 'example',
        directory: 'evals/cases/example',
        timeoutMinutes: 1,
        workspace: { repository: 'example/app', commit: 'abcdef0' },
        prompt: 'Task',
        checks: [],
    };
    const starting: EvalV2Tree = {
        files: new Map([
            ['start.txt', { bytes: new TextEncoder().encode('starting'), mode: 0o644 }],
        ]),
        directories: new Map(),
    };
    return {
        cli,
        entry,
        starting,
        requests,
        counts: () => ({ sessions, closes, cancels }),
        attempt: (selected: EvalV2Case = entry) =>
            new EvalV2Attempt(selected, setup, starting, 'local', {
                home: cli.home,
                runners,
                runtimes: {
                    resolve: () => ({
                        name: 'local',
                        placement: 'host',
                        async prepare(request) {
                            requests.push(request);
                            const runtime = await provider.prepare(request);
                            const cleanup = runtime.cleanup.bind(runtime);
                            runtime.cleanup = async () => {
                                await cleanup();
                                if (cleanupFailure)
                                    throw new Error('Fixture cleanup failed');
                            };
                            return runtime;
                        },
                    }),
                },
                environment: {
                    HOME: cli.root,
                    WORKBENCH_HOME: cli.home,
                    PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
                    OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
                    GH_TOKEN: 'fixture-placeholder-not-a-token',
                    GITHUB_TOKEN: 'fixture-placeholder-not-a-token',
                },
            }),
        async clean() {
            await staging.cleanup();
            for (const request of requests) {
                expect(
                    await stat(join(request.workspaceDirectory, '..')).catch(
                        () => undefined
                    )
                ).toBeUndefined();
                expect(
                    await stat(request.workbench.packageDirectory).catch(
                        () => undefined
                    )
                ).toBeUndefined();
                expect(
                    await stat(join(request.workspaceDirectory, '../../..')).catch(
                        () => undefined
                    )
                ).toBeUndefined();
                for (const asset of request.assets)
                    expect(
                        await stat(asset.path).catch(() => undefined)
                    ).toBeUndefined();
            }
        },
    };
}

async function git(directory: string, args: string[]): Promise<string> {
    const child = Bun.spawn(
        [
            'git',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'commit.gpgSign=false',
            '-c',
            'user.name=Workbench',
            '-c',
            'user.email=eval@workbench.invalid',
            ...args,
        ],
        {
            cwd: directory,
            stdout: 'pipe',
            stderr: 'ignore',
            env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' },
        }
    );
    const output = await new Response(child.stdout).text();
    if (await child.exited) throw new Error('Fixture git failed');
    return output.trim();
}

test('three steps keep files but not sessions or history, continue after timeout and sum unknown cost honestly', async () => {
    const prompts: string[] = [];
    const f = await fixture(async (directory, prompt, host) => {
        prompts.push(prompt);
        expect(await git(directory, ['rev-list', '--count', 'HEAD'])).toBe('1');
        expect(await git(directory, ['remote'])).toBe('');
        expect(await readFile(join(directory, 'start.txt'), 'utf8')).toBe('starting');
        if (prompt !== 'first')
            expect(await readFile(join(directory, 'carry.txt'), 'utf8')).toBe(
                prompt === 'second' ? 'first' : 'second'
            );
        await writeFile(join(directory, 'carry.txt'), prompt);
        await git(directory, ['add', '.']);
        await git(directory, ['commit', '--quiet', '-m', 'Agent files']);
        await host.emit({ type: 'output.text', data: { text: prompt } });
        await host.emit({
            type: 'usage.updated',
            data: {
                input_tokens: 3,
                output_tokens: 2,
                ...(prompt === 'second' ? {} : { cost_usd: 0.1 }),
            },
        });
        expect(
            await host.requestPermission({
                id: 'request',
                action: 'Write',
                resources: [],
                message: '',
                allowAlways: false,
            })
        ).toBe('reject');
        if (prompt === 'second') await new Promise<void>(() => {});
    });
    const entry: EvalV2Case = {
        name: f.entry.name,
        directory: f.entry.directory,
        timeoutMinutes: 1,
        ...(f.entry.workspace ? { workspace: f.entry.workspace } : {}),
        steps: ['first', 'second', 'third'].map((prompt) => ({
            prompt,
            checks: [],
            timeoutMinutes: prompt === 'second' ? 0.003 : 1,
        })),
    };
    const result = await f.attempt(entry).run();
    expect(result.steps.map((step) => step.complete)).toEqual([true, false, true]);
    expect(result.steps.map((step) => step.code)).toEqual([0, 124, 0]);
    expect(result.steps.map((step) => step.finalResponse)).toEqual(prompts);
    expect(result.steps.map((step) => step.usage.cost)).toEqual([0.1, null, 0.1]);
    expect(result.usage).toMatchObject({ cost: null, input: 9, output: 6 });
    expect(result.wallTimeMs).toBe(
        result.steps.reduce((sum, step) => sum + step.wallTimeMs, 0)
    );
    expect(
        result.steps.every(
            (step) =>
                step.permissionRejections === 1 &&
                step.rejectedPermissions[0] === 'Write'
        )
    ).toBe(true);
    expect(result.steps.every((step) => step.transcript.length > 0)).toBe(true);
    expect(f.counts()).toEqual({ sessions: 3, closes: 3, cancels: 1 });
    await f.clean();
});

test('parallel attempts hand owned folders to the callback and remove them afterwards', async () => {
    let arrived = 0;
    let release: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
        release = resolve;
    });
    const f = await fixture(async (directory, prompt, host) => {
        expect(
            await readFile(join(directory, 'carry.txt')).catch(() => undefined)
        ).toBeUndefined();
        await writeFile(join(directory, 'carry.txt'), prompt);
        if (++arrived === 2) release?.();
        await barrier;
        expect(await readFile(join(directory, 'carry.txt'), 'utf8')).toBe(prompt);
        await host.emit({ type: 'output.text', data: { text: prompt } });
    });
    const folders: string[] = [];
    const run = (prompt: string) =>
        f.attempt({ ...f.entry, prompt, checks: [] }).run(undefined, async (step) => {
            folders.push(step.files);
            expect(await readFile(join(step.files, 'carry.txt'), 'utf8')).toBe(prompt);
        });
    const [left, right] = await Promise.all([run('left'), run('right')]);
    for (const path of folders)
        expect(await stat(path).catch(() => undefined)).toBeUndefined();
    expect(left.usage.cost).toBeNull();
    expect(right.usage.cost).toBeNull();
    await f.clean();
});

test('failure before work stops the attempt and removes all workspaces', async () => {
    const f = await fixture(async () => {
        throw new Error('Fixture runner failed');
    });
    await expect(f.attempt().run()).rejects.toThrow('Fixture runner failed');
    expect(f.counts().sessions).toBe(1);
    await f.clean();
});

test('cancellation stops the attempt and removes all workspaces', async () => {
    const controller = new AbortController();
    const f = await fixture(async (_directory, _prompt, host) => {
        await host.emit({ type: 'output.text', data: { text: 'Started' } });
        controller.abort();
        await new Promise<void>(() => {});
    });
    await expect(f.attempt().run(controller.signal)).rejects.toThrow('cancelled');
    expect(f.counts()).toEqual({ sessions: 1, closes: 1, cancels: 1 });
    await f.clean();
});

test('cleanup errors do not replace a failure before work and do not leave files', async () => {
    const f = await fixture(async () => {
        throw new Error('Fixture runner failed');
    }, true);
    await expect(f.attempt().run()).rejects.toThrow('Fixture runner failed');
    await f.clean();
});

test('later steps keep ignored dependencies untracked and hand full tool records and output to the archive', async () => {
    const record = {
        id: 'tool1',
        name: 'Write',
        input: 'bounded input',
        output: 'bounded output',
        failed: false,
        exit_code: 0,
    };
    const f = await fixture(async (directory, prompt, host, outbox) => {
        if (prompt === 'first') {
            await writeFile(join(directory, '.gitignore'), 'node_modules/\n');
            await mkdir(join(directory, 'node_modules'));
            await writeFile(join(directory, 'node_modules/dependency'), 'installed');
        } else {
            expect(
                await readFile(join(directory, 'node_modules/dependency'), 'utf8')
            ).toBe('installed');
            expect(await git(directory, ['ls-files', 'node_modules'])).toBe('');
        }
        await writeFile(join(outbox, 'returned.txt'), prompt);
        await host.recordTool?.(record);
        await host.emit({ type: 'output.text', data: { text: prompt } });
    });
    const entry: EvalV2Case = {
        name: f.entry.name,
        directory: f.entry.directory,
        timeoutMinutes: 1,
        ...(f.entry.workspace ? { workspace: f.entry.workspace } : {}),
        steps: ['first', 'second'].map((prompt) => ({
            prompt,
            checks: [],
            timeoutMinutes: 1,
        })),
    };
    const result = await f.attempt(entry).run(undefined, async (step) => {
        expect(step.toolRecords).toEqual([record]);
        expect(await readFile(join(step.output, 'returned.txt'), 'utf8')).toBe(
            step.finalResponse
        );
        const path = step.archive?.path;
        if (!path) throw new Error('Missing archive');
        const restored = join(f.cli.root, `restored${step.finalResponse}`);
        await new EvalV2Archive(dirname(path)).unpack(path, restored);
        expect(await readFile(join(restored, 'output/returned.txt'), 'utf8')).toBe(
            step.finalResponse
        );
        expect(
            await stat(join(restored, 'workspace/node_modules')).catch(() => undefined)
        ).toBeUndefined();
    });
    expect(result.steps).toHaveLength(2);
    await f.clean();
});

test('a link outside the workspace is left out and listed, and the attempt still finishes', async () => {
    const f = await fixture(async (directory, _prompt, host) => {
        await symlink('/usr/bin', join(directory, 'tools'));
        await writeFile(join(directory, 'answer.py'), 'print("finished")');
        await host.emit({ type: 'output.text', data: { text: 'Finished' } });
    });
    const result = await f.attempt().run(undefined, async (step) => {
        expect(step.archive?.omitted).toEqual(['work/tools']);
        expect(await readFile(join(step.files, 'answer.py'), 'utf8')).toBe(
            'print("finished")'
        );
    });
    expect(result.steps).toHaveLength(1);
    await f.clean();
});

test("checks get a virtual environment's Python, and a lookalike link does not pass", async () => {
    const f = await fixture(async (directory, _prompt, host) => {
        for (const folder of ['.venv/bin', 'other/bin'])
            await mkdir(join(directory, folder), { recursive: true });
        await writeFile(join(directory, '.venv/pyvenv.cfg'), 'home = /usr/bin');
        for (const folder of ['.venv', 'other'])
            await symlink('/usr/bin/python3', join(directory, folder, 'bin/python'));
        await symlink('python', join(directory, '.venv/bin/python3'));
        await host.emit({ type: 'output.text', data: { text: 'Finished' } });
    });
    await f.attempt().run(undefined, async (step) => {
        expect(await readlink(join(step.files, '.venv/bin/python'))).toBe(
            '/usr/bin/python3'
        );
        expect(step.archive?.omitted.sort()).toEqual([
            'work/.venv',
            'work/other/bin/python',
        ]);
    });
    await f.clean();
});

test('an unreadable outbox fails the attempt rather than handing back empty output', async () => {
    const f = await fixture(async (_directory, _prompt, host, outbox) => {
        await host.emit({ type: 'output.text', data: { text: 'Finished' } });
        await rm(outbox, { recursive: true });
    });
    await expect(f.attempt().run()).rejects.toThrow('EVAL_OUTPUT_FAILED');
    await f.clean();
});

test('callback failures remove owned finished folders without replacing the error', async () => {
    const f = await fixture(async (_directory, _prompt, host) => {
        await host.emit({ type: 'output.text', data: { text: 'Finished' } });
    });
    let path = '';
    await expect(
        f.attempt().run(undefined, async (step) => {
            path = step.files;
            throw new Error('grading failed');
        })
    ).rejects.toThrow('grading failed');
    expect(await stat(path).catch(() => undefined)).toBeUndefined();
    await f.clean();
});

test('an agent timeout is graded on its retained files after the session closes', async () => {
    const f = await fixture(async (directory, _prompt, host) => {
        await writeFile(join(directory, 'finished.txt'), 'finished');
        await host.emit({ type: 'output.text', data: { text: 'Started' } });
        await new Promise<void>(() => {});
    });
    let graded = false;
    const result = await f
        .attempt({ ...f.entry, prompt: 'Work', checks: [], timeoutMinutes: 0.003 })
        .run(undefined, async (step) => {
            expect(step.code).toBe(124);
            expect(f.counts().closes).toBe(1);
            const grade = await new EvalV2Scripts({
                async run() {
                    return {
                        code:
                            (await readFile(
                                join(step.files, 'finished.txt'),
                                'utf8'
                            )) === 'finished'
                                ? 0
                                : 1,
                        output: '',
                    };
                },
            }).grade(
                [{ id: 'finished', optional: false, run: 'test finished files' }],
                1
            );
            expect(grade.passed).toBe(true);
            graded = true;
        });
    expect(graded).toBe(true);
    expect(result.steps[0]?.complete).toBe(false);
    await f.clean();
});
