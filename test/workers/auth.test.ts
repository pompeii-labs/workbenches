import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeSignIn } from '../../src/auth/claudecode.js';
import type { ResolvedAuth } from '../../src/auth/contracts.js';
import { PendingAuthentication } from '../../src/auth/pending.js';
import { Connection } from '../../src/database/connection.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { RunControl } from '../../src/runs/control.js';
import { RunEvents } from '../../src/runs/events.js';
import { NativeRequests } from '../../src/runs/native-requests.js';
import { Services } from '../../src/workbench/services.js';
import { WorkerApi } from '../../src/workers/api.js';
import { WorkerDaemon } from '../../src/workers/daemon.js';
import { WorkerEngine } from '../../src/workers/engine.js';
import { WorkerHome } from '../../src/workers/home.js';
import { WorkerLog } from '../../src/workers/log.js';
import { fixtureConfiguration, fixtureWorkbench } from '../runners/opencode/fixture.js';
import {
    FakeRunHost,
    FakeWorkerServer,
    runStart,
    TestRunEnvironment,
    WORKER_KEY,
} from './fixture.js';
import { commandSession, storedSession } from './storage.js';

test('worker needs_auth accepts native and one code through command answers without leaking it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-worker-auth-'));
    const home = new WorkerHome(directory);
    const server = new FakeWorkerServer();
    const connection = Connection.open(home.root);
    const services = new Services(home.root, connection);
    const runners = RunnerRegistry.standard();
    const log = new WorkerLog(home, 'auth-fixture');
    const controls = new RunControl(connection, commandSession);
    const requests = new NativeRequests();
    const abort = new AbortController();
    const writes: string[] = [];
    const exited = Promise.withResolvers<number>();
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    let signedIn = false;
    const bytes = new TextEncoder();
    const selected: ResolvedAuth = {
        kind: 'native',
        provider: 'openai',
        nativeProvider: 'openai',
        authenticationMethod: 'oauth',
        configuration: fixtureConfiguration(fixtureWorkbench('/package', '/workspace')),
    };
    const engine = new WorkerEngine({
        home,
        services,
        runners,
        worker: 'auth-fixture',
        api: server.url,
        environment: new TestRunEnvironment(home, runners, {}),
        download: async () => {
            throw new Error('No package download in this fixture');
        },
    });
    const host = new FakeRunHost();
    host.launch = async () => commandSession;
    host.command = (session, command, context) =>
        engine.command(session, command, context);
    host.events = (session, after) => engine.events(session, after);
    host.active = (session) => engine.active(session);
    const registration = {
        version: 1 as const,
        id: 'wrk_1',
        slug: 'auth-fixture',
        name: 'auth-fixture',
        organization: 'fixture',
        key: WORKER_KEY,
        api_url: server.url,
        registered_at: new Date().toISOString(),
    };
    const daemon = new WorkerDaemon({
        home,
        registration,
        host,
        log,
        api: new WorkerApi(server.url),
        settings: { runtimes: ['local'], slots: 1 },
        version: '1.0.0',
        machine: {
            describe: async () => ({
                os: 'linux',
                arch: 'x64',
                cpus: 1,
                memory_gb: 1,
                gpus: [],
                docker: null,
                runners: [],
            }),
        },
        tickMilliseconds: 10,
    });
    let running: Promise<number> | undefined;
    let receiving: Promise<void> | undefined;
    let completion: Promise<void> | undefined;
    try {
        await storedSession(services, home, { id: commandSession, status: 'running' });
        const events = new RunEvents({
            runId: commandSession,
            runner: 'opencode',
            onEvent: (event) =>
                services.runs.appendEvent(commandSession, event).then(() => {}),
        });
        await events.emit('run.started', {});
        const pending = new PendingAuthentication(
            {
                options: () => [{ kind: 'native', runner: 'opencode' }],
                resolve: async () => selected,
                signIn: () =>
                    new ClaudeCodeSignIn({
                        launch: () => ({
                            stdout: new ReadableStream({
                                start(controller) {
                                    output = controller;
                                    controller.enqueue(
                                        bytes.encode('https://auth.example/signin\n')
                                    );
                                },
                            }),
                            exited: exited.promise,
                            stdin: {
                                write(code) {
                                    writes.push(String(code));
                                    output?.enqueue(bytes.encode(String(code)));
                                    output?.close();
                                    signedIn = true;
                                    exited.resolve(0);
                                },
                                end() {},
                            },
                            kill() {},
                        }),
                        probe: async () => signedIn,
                        cancel: () => {
                            exited.resolve(1);
                        },
                    }).start(),
            },
            events
        );
        requests.authentication = pending;
        completion = pending.wait().then(async () => {
            await events.emit('run.completed', { duration_ms: 1 });
            await services.runs.update(commandSession, { status: 'completed' });
        });
        receiving = (async () => {
            for (let index = 0; index < 2; index++) {
                const request = await controls.receive(abort.signal);
                if (request) await requests.answerAuthentication(request, controls);
            }
        })();
        running = daemon.run();
        await server.next((message) => message.type === 'hello');
        server.send(runStart({ runtime: 'local', image_pull: null, auth: 'native' }));
        await server.next((message) => message.type === 'events');
        expect(
            (
                await services.supervision.snapshot(
                    await services.runs.read(commandSession)
                )
            ).state
        ).toBe('needs_auth');
        const answer = async (id: string, response: string) => {
            server.send({
                type: 'command',
                command_id: id,
                run_id: 'run_1',
                kind: 'answer',
                payload: { request_id: pending.id, response },
            });
            expect(
                await server.next(
                    (message) =>
                        message.type === 'command.done' && message.command_id === id
                )
            ).toMatchObject({ status: 'delivered' });
        };
        await answer('native-answer', 'native');
        await answer('code-answer', 'MUST_NOT_RENDER_SIGNIN_CODE');
        await completion;
        await receiving;
        await server.next(
            (message) =>
                message.type === 'events' &&
                server.events('run_1').some((event) => event.type === 'run.completed')
        );
        expect(writes).toEqual(['MUST_NOT_RENDER_SIGNIN_CODE\n']);
        expect(
            server
                .events('run_1')
                .filter((event) => event.type === 'authentication.requested')
        ).toHaveLength(2);
        expect(
            server
                .events('run_1')
                .some((event) => event.type === 'authentication.completed')
        ).toBeTrue();
        daemon.terminate();
        await running;
        expect(JSON.stringify(server.received)).not.toContain(
            'MUST_NOT_RENDER_SIGNIN_CODE'
        );
        expect(await readFile(home.logPath, 'utf8')).not.toContain(
            'MUST_NOT_RENDER_SIGNIN_CODE'
        );
        expect(
            JSON.stringify(connection.all('SELECT * FROM control_requests'))
        ).not.toContain('MUST_NOT_RENDER_SIGNIN_CODE');
        expect(
            JSON.stringify(connection.all('SELECT * FROM control_receipts'))
        ).not.toContain('MUST_NOT_RENDER_SIGNIN_CODE');
    } finally {
        requests.rejectAll();
        abort.abort();
        daemon.terminate();
        await running;
        await receiving;
        await completion?.catch(() => {});
        server.stop();
        connection.close();
        await rm(directory, { recursive: true, force: true });
    }
});
