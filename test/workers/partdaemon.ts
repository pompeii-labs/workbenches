import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { WorkbenchPackage } from '../../src/catalog/package.js';
import { Connection } from '../../src/database/connection.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { Services } from '../../src/workbench/services.js';
import { Workbench } from '../../src/workbench/workbench.js';
import { WorkerApi } from '../../src/workers/api.js';
import { WorkerDaemon } from '../../src/workers/daemon.js';
import { WorkerEngine } from '../../src/workers/engine.js';
import type { WorkerEval } from '../../src/workers/evalprotocol.js';
import { WorkerHome } from '../../src/workers/home.js';
import { WorkerLog } from '../../src/workers/log.js';
import { WorkerParts } from '../../src/workers/parts.js';
import { WorkerPartState } from '../../src/workers/partstate.js';
import type { RunStart } from '../../src/workers/protocol.js';
import { seedModelCatalogFixture } from '../model-catalog-fixture.js';
import { runStart, TestRunEnvironment, WORKER_KEY } from './fixture.js';
import { PartFixture } from './partfixture.js';

export class PartDaemonFixture {
    readonly uploaded = new Map<string, Uint8Array>();
    readonly home: WorkerHome;
    readonly connection: Connection;
    readonly services: Services;
    readonly runners = RunnerRegistry.standard();
    daemon: WorkerDaemon | undefined;
    running: Promise<number> | undefined;
    private constructor(readonly fixture: PartFixture) {
        this.home = new WorkerHome(fixture.cli.home);
        this.connection = Connection.open(this.home.root);
        this.services = new Services(this.home.root, this.connection);
    }

    static async create(): Promise<PartDaemonFixture> {
        const fixture = await PartFixture.create();
        const f = new PartDaemonFixture(fixture);
        await f.home.ensure();
        await seedModelCatalogFixture(f.home.root);
        const server = fixture.server;
        server.routes.set('GET /package', () => new Response('package'));
        const base = '/v1/runs/run_1/outcome';
        server.routes.set(`POST ${base}/files`, async (request) => {
            const body: unknown = await request.json();
            if (
                !body ||
                typeof body !== 'object' ||
                !('path' in body) ||
                typeof body.path !== 'string' ||
                !('size' in body) ||
                typeof body.size !== 'number'
            )
                throw new Error('Malformed upload');
            const path = body.path;
            const encoded = encodeURIComponent(path);
            server.routes.set(`PUT /upload/${encoded}`, async (request) => {
                f.uploaded.set(path, new Uint8Array(await request.arrayBuffer()));
                return new Response('', { headers: { ETag: '"stored"' } });
            });
            server.routes.set(`POST ${base}/files/${encoded}/complete`, () =>
                Response.json({ path, size: body.size })
            );
            return Response.json({
                upload: path,
                part_bytes: 1024 * 1024,
                parts: [`${server.url}/upload/${encoded}`],
            });
        });
        server.routes.set(`POST ${base}/complete`, () =>
            Response.json({ stored: true })
        );
        server.welcome = () => ({
            type: 'welcome',
            worker: { id: 'wrk_1', slug: 'mini' },
            organization: 'acme',
            stored: [
                {
                    run_id: 'run_1',
                    sequence: server.events('run_1').at(-1)?.sequence ?? 0,
                },
            ],
        });
        return f;
    }

    async start(): Promise<void> {
        const { server, cli } = this.fixture;
        const workbench = await Workbench.load(cli.packageDirectory, this.runners);
        const files = await new WorkbenchPackage(workbench).files();
        const base = this.fixture.dependencies().environment;
        const engine = new WorkerEngine({
            worker: 'mini',
            api: server.url,
            home: this.home,
            services: this.services,
            runners: this.runners,
            environment: new TestRunEnvironment(this.home, this.runners, base),
            versions: { check: async () => {} },
            parts: new WorkerParts(
                this.home.root,
                server.url,
                undefined,
                resolve('src/cli.ts')
            ),
            download: async (url) => {
                const response = await fetch(url);
                await response.body?.cancel();
                return {
                    manifest: workbench.manifest,
                    files,
                    selector: 'version',
                    source: `${server.url}/package`,
                    revision: 'version',
                };
            },
        });
        this.daemon = new WorkerDaemon({
            home: this.home,
            host: engine,
            registration: {
                version: 1,
                id: 'wrk_1',
                slug: 'mini',
                name: 'mini',
                organization: 'acme',
                key: WORKER_KEY,
                api_url: server.url,
                registered_at: '2026-01-01T00:00:00Z',
            },
            settings: { runtimes: ['local'], slots: 1 },
            api: new WorkerApi(server.url),
            log: new WorkerLog(this.home, 'mini'),
            version: '1.0.0',
            machine: {
                describe: async () => ({
                    os: 'linux',
                    arch: 'x64',
                    cpus: 4,
                    memory_gb: 8,
                    gpus: [],
                    docker: null,
                    runners: [{ name: workbench.manifest.runner, version: '0.84.3' }],
                }),
            },
            tickMilliseconds: 10,
            backoff: () => 10,
        });
        const from = server.received.length;
        this.running = this.daemon.run();
        await server.next((message) => message.type === 'hello', from);
    }

    send(
        part: WorkerEval,
        task = 'Make a greeting',
        minutes = 1,
        overrides: Partial<RunStart> = {}
    ): void {
        this.fixture.server.send({
            ...runStart({
                runtime: 'local',
                image_pull: null,
                workspace: null,
                task,
                max_minutes: minutes,
                env: {
                    OPENAI_API_KEY: 'fixture-placeholder-not-a-key',
                    GH_TOKEN: 'placeholder-github-token',
                },
                workbench: {
                    version_id: 'version',
                    download_url: `${this.fixture.server.url}/package`,
                },
                ...overrides,
            }),
            eval: part,
        });
    }

    async stop(): Promise<void> {
        this.daemon?.terminate();
        await this.running;
        this.daemon = undefined;
    }

    async finished(timeout = 15000): Promise<void> {
        await this.fixture.server.next(
            (message) =>
                message.type === 'events' &&
                this.fixture.server
                    .events('run_1')
                    .some((event) =>
                        ['run.completed', 'run.failed', 'run.cancelled'].includes(
                            event.type
                        )
                    ),
            0,
            timeout
        );
    }

    async empty(): Promise<boolean> {
        const state = new WorkerPartState(this.home.root, 'run_1');
        const paths = [
            join(state.directory, 'files'),
            join(state.directory, 'output'),
            join(this.home.root, 'workspaces/run_1'),
            new TestRunEnvironment(this.home, this.runners).temporaryDirectory('run_1'),
            this.home.dockerConfigDirectory('run_1'),
        ];
        for (const path of paths)
            if (await stat(path).catch(() => undefined)) return false;
        return true;
    }

    async slowRunner(): Promise<string> {
        const bin = join(this.fixture.cli.root, 'slowbin');
        await mkdir(bin);
        const marker = join(this.fixture.cli.root, 'release');
        const original = await readFile(resolve('test/fixtures/evals/bin/pi'), 'utf8');
        await writeFile(
            join(bin, this.fixture.cli.runner),
            original.replace(
                "if (command.type !== 'prompt') return;",
                `if (command.type !== 'prompt') return;
if (command.message === 'Wait') {
  writeFileSync('started.txt', 'started');
  emit({type:'tool_execution_start',toolCallId:'call',toolName:'write',args:{}});
  const timer = setInterval(() => {
    try { require('node:fs').accessSync(${JSON.stringify(marker)}); } catch { return; }
    clearInterval(timer);
    emit({type:'agent_end',messages:[]});
    emit({type:'agent_settled',aborted:false});
  }, 20);
  return;
}`
            ),
            { mode: 0o700 }
        );
        // The package's runner is found on the same per-test PATH as ordinary worker runs.
        const dependencies = this.fixture.dependencies.bind(this.fixture);
        this.fixture.dependencies = () => {
            const result = dependencies();
            result.environment.PATH = `${bin}:${result.environment.PATH ?? ''}`;
            return result;
        };
        return marker;
    }

    async clean(): Promise<void> {
        const state = new WorkerPartState(this.home.root, 'run_1');
        if ((await state.status())?.terminal === false) {
            await state.cancel();
            const deadline = Date.now() + 10000;
            while ((await state.status())?.terminal === false && Date.now() < deadline)
                await Bun.sleep(10);
            await new WorkerParts(this.home.root, this.fixture.server.url).fail(
                state.session,
                'Test cleanup'
            );
        }
        await this.stop();
        this.connection.close();
        await this.fixture.clean();
    }
}
