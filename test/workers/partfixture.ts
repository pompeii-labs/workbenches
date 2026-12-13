import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CliFixture } from '../../src/evals/cli.fixture.js';
import type { EvalExecutionDependencies } from '../../src/evals/execution.js';
import { EvalV2Archive } from '../../src/evals/v2/archive.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import type { RunnerSessionHost } from '../../src/runners/session.js';
import type {
    PreparedRuntime,
    RuntimePrepareRequest,
} from '../../src/runtimes/contracts.js';
import { LocalRuntimeProvider } from '../../src/runtimes/local.js';
import { NodeHost } from '../../src/workbench/host.js';
import { Workbench } from '../../src/workbench/workbench.js';
import { WorkerPartExecution } from '../../src/workers/partexecution.js';
import { WorkerPartFiles } from '../../src/workers/partfiles.js';
import { FakeWorkerServer } from './fixture.js';

export class PartFixture {
    readonly server = new FakeWorkerServer();
    readonly runners = RunnerRegistry.standard();
    readonly requests: RuntimePrepareRequest[] = [];
    readonly downloads: string[] = [];
    sessions = 0;
    cancels = 0;
    closes = 0;
    openingMs = 0;
    action: (
        runtime: PreparedRuntime,
        host: RunnerSessionHost,
        prompt: string
    ) => Promise<void> = async () => {};
    private constructor(readonly cli: CliFixture) {}

    static async create(): Promise<PartFixture> {
        const f = new PartFixture(await CliFixture.create());
        const workbench = await Workbench.load(f.cli.packageDirectory, f.runners);
        const harness = f.runners.resolve(workbench.manifest.runner);
        const prepare = harness.prepare.bind(harness);
        harness.prepare = async (...args) => {
            const runner = await prepare(...args);
            runner.startSession = async (runtime, options) => {
                if (f.openingMs) await Bun.sleep(f.openingMs);
                f.sessions++;
                const host = options.host;
                if (!host) throw new Error('Missing host');
                return {
                    id: 'session',
                    async prompt(prompt) {
                        if (typeof prompt !== 'string')
                            throw new Error('Expected text');
                        await f.action(runtime, host, prompt);
                        return { reason: 'completed' };
                    },
                    async cancelTurn() {
                        f.cancels++;
                    },
                    async close() {
                        f.closes++;
                    },
                };
            };
            return runner;
        };
        return f;
    }

    dependencies(): EvalExecutionDependencies {
        const provider = new LocalRuntimeProvider({ host: new NodeHost() });
        return {
            home: this.cli.home,
            runners: this.runners,
            environment: {
                HOME: this.cli.root,
                WORKBENCH_HOME: this.cli.home,
                PATH: `${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
                OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
                GH_TOKEN: 'fixture-placeholder-github-token',
                GITHUB_TOKEN: 'fixture-placeholder-github-token',
            },
            runtimes: {
                resolve: () => ({
                    name: 'local',
                    placement: 'host',
                    prepare: async (request) => {
                        this.requests.push(request);
                        return provider.prepare(request);
                    },
                }),
            },
        };
    }

    async executor(api = this.server.url) {
        const root = join(this.cli.root, crypto.randomUUID());
        const output = join(this.cli.root, crypto.randomUUID());
        await mkdir(root);
        const workbench = await Workbench.load(this.cli.packageDirectory, this.runners);
        return {
            root,
            output,
            workbench,
            execution: new WorkerPartExecution(
                workbench,
                this.dependencies(),
                new WorkerPartFiles(api, root),
                root,
                output,
                ['fixture-placeholder-not-a-key']
            ),
            cleanup: async () => {
                await rm(root, { recursive: true, force: true });
                await rm(output, { recursive: true, force: true });
            },
        };
    }

    async archive(
        files: Record<string, string>,
        output: Record<string, string> = {}
    ): Promise<string> {
        const root = join(this.cli.root, crypto.randomUUID());
        await mkdir(join(root, 'workspace'), { recursive: true });
        await mkdir(join(root, 'output'));
        for (const [prefix, entries] of [
            ['workspace', files],
            ['output', output],
        ] as const)
            for (const [path, text] of Object.entries(entries)) {
                await mkdir(dirname(join(root, prefix, path)), { recursive: true });
                await writeFile(join(root, prefix, path), text);
            }
        const archive = await new EvalV2Archive(root).write(
            'files',
            join(root, 'workspace'),
            join(root, 'output')
        );
        if (!archive.path) throw new Error('Missing archive');
        const bytes = await readFile(archive.path);
        const path = `/${crypto.randomUUID()}`;
        this.server.routes.set(`GET ${path}`, () => {
            this.downloads.push(path);
            return new Response(bytes);
        });
        return `${this.server.url}${path}`;
    }

    async hidden(): Promise<string> {
        const root = join(this.cli.root, crypto.randomUUID());
        await mkdir(join(root, 'case'), { recursive: true });
        await mkdir(join(root, 'shared'));
        await mkdir(join(root, 'output'));
        await writeFile(join(root, 'case/check.txt'), 'case support');
        await writeFile(join(root, 'shared/check.txt'), 'shared support');
        await writeFile(join(root, 'reply'), 'finished reply');
        await writeFile(join(root, 'output/file.txt'), 'returned');
        const path = join(root, 'hidden.tar.gz');
        const child = Bun.spawn([
            'tar',
            '--format=posix',
            '-czf',
            path,
            '-C',
            root,
            'case',
            'shared',
            'reply',
            'output',
        ]);
        if (await child.exited) throw new Error('Cannot pack hidden files');
        const bytes = await readFile(path);
        const url = `/${crypto.randomUUID()}`;
        this.server.routes.set(`GET ${url}`, () => {
            this.downloads.push(url);
            return new Response(bytes);
        });
        return `${this.server.url}${url}`;
    }

    async clean(): Promise<void> {
        this.server.stop();
        await rm(this.cli.root, { recursive: true, force: true });
    }

    async outputNames(path: string): Promise<string[]> {
        return (await readdir(path)).sort();
    }
}
