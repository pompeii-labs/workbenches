import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    realpath,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotGuard } from '../src/catalog/guard.js';
import { CatalogWriter } from '../src/catalog/writer.js';
import { Connection } from '../src/database/connection.js';
import { LeaseStore } from '../src/database/leases.js';
import { ProcessProbe } from '../src/processes/probe.js';
import { RegistryClient } from '../src/registry/client.js';
import type { WorkbenchEvent } from '../src/runs/index.js';
import { RunStore } from '../src/runs/index.js';
import { RunReconciliationLease } from '../src/runs/reconciliation.js';
import type { ResolvedWorkbenchReference } from '../src/workbench/index.js';
import { Services } from '../src/workbench/services.js';

const temporaryDirectories: string[] = [];
const connections: Connection[] = [];

function open(home: string) {
    const connection = Connection.open(home);
    connections.push(connection);
    return Object.assign(new Services(home, connection), { connection });
}

afterEach(async () => {
    for (const connection of connections.splice(0)) connection.close();
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true }))
    );
});

describe('durable Workbench runs', () => {
    test('stores the real local workspace in run requests and session metadata', async () => {
        const home = await temporaryHome();
        const services = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const alias = join(home, 'workspace-alias');
        await symlink(resolved.workspaceDirectory, alias, 'dir');
        resolved.workspaceDirectory = alias;
        const stored = await services.dispatcher.prepare({
            resolved,
            task: 'inspect',
            mode: 'detached',
        });
        const canonical = await realpath(alias);
        expect(stored.workspace).toBe(canonical);
        expect((await services.runs.takeRequest(stored.id)).workspace).toBe(canonical);
        expect(
            (await services.sessions.read(stored.session_id ?? stored.id)).workspace
        ).toBe(canonical);
    });

    test('stores private metadata and consumes the task request once', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store, 'secret task');
        const database = new Database(join(home, 'wb.db'), { readonly: true });

        expect((await stat(join(home, 'wb.db'))).mode & 0o777).toBe(0o600);
        expect(await readdir(home)).not.toContain('runs');
        expect(database.query('SELECT count(*) AS n FROM run_requests').get()).toEqual({
            n: 1,
        });
        expect(await store.takeRequest(run.id)).toMatchObject({
            task: 'secret task',
        });
        await expect(store.takeRequest(run.id)).rejects.toThrow(
            'request is unavailable'
        );
        expect(database.query('SELECT count(*) AS n FROM run_requests').get()).toEqual({
            n: 0,
        });
        expect(
            JSON.stringify(database.query('SELECT * FROM runs').all())
        ).not.toContain('secret task');
        database.close();
    });

    test('replays events in order and stops after terminal metadata', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        await store.appendEvent(run.id, event(run.id, 1, 'run.started'));
        await store.appendEvent(run.id, event(run.id, 2, 'run.completed'));
        await store.update(run.id, {
            status: 'completed',
            exit_code: 0,
            finished_at: '2026-08-18T00:00:01.000Z',
        });

        const events: WorkbenchEvent[] = [];
        for await (const next of store.follow(run.id, {
            pollMilliseconds: 1,
        })) {
            events.push(next);
        }
        expect(events.map((next) => next.sequence)).toEqual([1, 2]);
        expect((await store.read(run.id)).status).toBe('completed');
    });

    test('continues event observation after a persisted sequence cursor', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        await store.appendEvent(run.id, event(run.id, 1, 'run.started'));
        await store.appendEvent(run.id, event(run.id, 2, 'run.started'));
        await store.appendEvent(run.id, event(run.id, 3, 'run.completed'));
        await store.update(run.id, { status: 'completed' });

        const events: WorkbenchEvent[] = [];
        for await (const next of store.follow(run.id, {
            afterSequence: 2,
            pollMilliseconds: 1,
        })) {
            events.push(next);
        }

        expect(events.map((next) => next.sequence)).toEqual([3]);
    });

    test('drains events appended before terminal metadata becomes visible', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        await store.appendEvent(run.id, event(run.id, 1, 'run.started'));
        const iterator = store
            .follow(run.id, { pollMilliseconds: 1 })
            [Symbol.asyncIterator]();

        expect(await iterator.next()).toMatchObject({
            done: false,
            value: { sequence: 1, type: 'run.started' },
        });
        await store.appendEvent(run.id, event(run.id, 2, 'run.completed'));
        await store.update(run.id, { status: 'completed' });

        expect(await iterator.next()).toMatchObject({
            done: false,
            value: { sequence: 2, type: 'run.completed' },
        });
        expect(await iterator.next()).toEqual({ done: true, value: undefined });
    });

    test('stops live event observation when its client detaches', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        const controller = new AbortController();
        const iterator = store
            .follow(run.id, {
                signal: controller.signal,
                pollMilliseconds: 100,
            })
            [Symbol.asyncIterator]();
        const pending = iterator.next();

        await Bun.sleep(5);
        controller.abort();

        expect(await pending).toEqual({ done: true, value: undefined });
    });

    test('selects the latest dispatched run and rejects malformed IDs', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const first = await fixtureRun(store);
        await new Promise((resolve) => setTimeout(resolve, 2));
        const second = await fixtureRun(store);

        expect((await store.latest()).id).toBe(second.id);
        expect(first.id).not.toBe(second.id);
        expect(() => RunStore.validateId('../../escape')).toThrow('Invalid run ID');
    });

    test('marks abandoned worker records as failed during reconciliation', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        await store.update(run.id, {
            status: 'running',
            pid: 2_147_483_647,
            started_at: '2026-08-18T00:00:00.000Z',
        });

        expect(await store.reconcile(await store.read(run.id))).toMatchObject({
            status: 'failed',
            exit_code: 1,
        });
        expect((await store.readEvents(run.id)).at(-1)).toMatchObject({
            type: 'run.failed',
            data: { message: 'Workbench run worker exited unexpectedly' },
        });
    });

    for (const code of ['EPERM', 'EACCES', 'EIO']) {
        test(`does not fail a worker when process inspection returns ${code}`, async () => {
            const home = await temporaryHome();
            const { runs: store } = open(home);
            const run = await fixtureRun(store);
            const running = await store.update(run.id, {
                status: 'running',
                pid: process.pid,
            });
            const probe = spyOn(process, 'kill').mockImplementation(() => {
                throw Object.assign(new Error('inspection failed'), { code });
            });
            try {
                expect(() => store.assertWorkerAlive(running)).not.toThrow();
                expect((await store.reconcile(running)).status).toBe('running');
                expect(await store.readEvents(run.id)).toEqual([]);
            } finally {
                probe.mockRestore();
            }
        });
    }

    test('does not steal a reconciliation lease from an inaccessible process', async () => {
        const home = await temporaryHome();
        const database = Connection.open(home);
        connections.push(database);
        database.run(
            'INSERT INTO leases (name, token, pid, acquired_at) VALUES (?, ?, ?, ?)',
            'reconcile:test',
            'existing',
            process.pid,
            Date.now()
        );
        const inspected = Promise.withResolvers<void>();
        const probe = spyOn(process, 'kill').mockImplementation(() => {
            inspected.resolve();
            throw Object.assign(new Error('inspection failed'), { code: 'EPERM' });
        });
        let entered = false;
        const pending = new RunReconciliationLease(
            'test',
            new LeaseStore(database, new ProcessProbe())
        ).exclusive(async () => {
            entered = true;
        });
        try {
            await inspected.promise;
            expect(
                database.one(
                    'SELECT token FROM leases WHERE name = ?',
                    'reconcile:test'
                )
            ).toEqual({ token: 'existing' });
            expect(entered).toBeFalse();
        } finally {
            probe.mockRestore();
            database.run('DELETE FROM leases WHERE name = ?', 'reconcile:test');
            await pending;
        }
        expect(entered).toBeTrue();
    });

    test('reconciles an abandoned worker exactly once across concurrent readers', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const run = await fixtureRun(store);
        await store.update(run.id, {
            status: 'running',
            pid: 2_147_483_647,
            started_at: '2026-08-18T00:00:00.000Z',
        });

        const [first, second] = await Promise.all([
            store.reconcile(await store.read(run.id)),
            store.reconcile(await store.read(run.id)),
        ]);

        expect(first.status).toBe('failed');
        expect(second.status).toBe('failed');
        expect(
            (await store.readEvents(run.id)).filter(
                (candidate) => candidate.type === 'run.failed'
            )
        ).toHaveLength(1);
    });

    test('recovers terminal metadata from the event written before a worker exit', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const cases = [
            { type: 'run.completed' as const, status: 'completed', exitCode: 0 },
            { type: 'run.cancelled' as const, status: 'cancelled', exitCode: 130 },
            { type: 'run.failed' as const, status: 'failed', exitCode: 17 },
        ];
        for (const candidate of cases) {
            const run = await fixtureRun(store);
            await store.update(run.id, {
                status: 'running',
                pid: 2_147_483_647,
                started_at: '2026-08-18T00:00:00.000Z',
            });
            await store.appendEvent(run.id, {
                ...event(run.id, 1, candidate.type),
                timestamp: '2026-08-18T00:00:01.000Z',
                data: { exit_code: candidate.exitCode },
            });

            expect(await store.reconcile(await store.read(run.id))).toMatchObject({
                status: candidate.status,
                exit_code: candidate.exitCode,
                finished_at: '2026-08-18T00:00:01.000Z',
            });
            expect(await store.readEvents(run.id)).toHaveLength(1);
        }
    });

    test('measures and removes only terminal run storage', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const active = await fixtureRun(store);
        const terminal = await fixtureRun(store);
        await store.update(terminal.id, { status: 'completed' });

        expect(await store.size(terminal.id)).toBeGreaterThan(0);
        await expect(store.removeTerminal(active.id)).rejects.toThrow(
            'Active Workbench run cannot be removed'
        );
        await store.removeTerminal(terminal.id);
        await expect(store.read(terminal.id)).rejects.toThrow(
            'Workbench run does not exist'
        );
        expect((await store.read(active.id)).status).toBe('dispatched');
    });

    test('lists runs newest first across execution modes', async () => {
        const home = await temporaryHome();
        const { runs: store } = open(home);
        const foreground = await fixtureRun(store, 'task', 'foreground');
        await new Promise((resolve) => setTimeout(resolve, 2));
        const completed = await fixtureRun(store);
        await store.update(completed.id, { status: 'completed' });
        await new Promise((resolve) => setTimeout(resolve, 2));
        const active = await fixtureRun(store);

        expect((await store.list()).map((run) => run.id)).toEqual([
            active.id,
            completed.id,
            foreground.id,
        ]);
    });

    test('stores the Workbench reference without derived routes or credentials', async () => {
        const home = await temporaryHome();
        const { runs: store, dispatcher } = open(home);
        const resolved = await fixtureReference(home, 'pi');
        const run = await dispatcher.prepare({
            resolved,
            task: 'inspect',
            mode: 'detached',
            reference: 'publisher/project#core',
        });

        expect(run).toMatchObject({
            runner: 'pi',
            model: 'manifest/model',
            runtime: 'local',
        });
        const request = await store.takeRequest(run.id);
        expect(request.reference).toBe('publisher/project#core');
        expect(JSON.stringify(request)).not.toContain('authenticated');
        expect(JSON.stringify(request)).not.toContain('provider');
    });

    test('carries a named connection override across the detached worker boundary', async () => {
        const home = await temporaryHome();
        const { runs: store, dispatcher } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const run = await dispatcher.prepare({
            resolved,
            task: 'inspect',
            mode: 'detached',
            connection: 'openai-codex',
        });

        expect(await store.takeRequest(run.id)).toMatchObject({
            connection: 'openai-codex',
        });
    });

    test('links every interactive execution to one stable native session', async () => {
        const home = await temporaryHome();
        const { dispatcher, runs, sessions, resolver } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const first = await dispatcher.prepare({
            resolved,
            mode: 'interactive',
            reference: 'creator',
            workspaces: [
                {
                    name: 'application',
                    path: '/workspace/application',
                    access: 'read-write',
                },
            ],
        });

        expect(first.session_id).toBe(first.id);
        const created = await sessions.read(first.id);
        expect(created).toMatchObject({
            id: first.id,
            latest_run_id: first.id,
            reference: 'creator',
        });
        expect(created.native_session_id).toBeUndefined();
        const firstRequest = await runs.takeRequest(first.id);
        expect(firstRequest.session_id).toBe(first.id);
        expect(firstRequest.native_session_id).toBeUndefined();

        const ready = await sessions.update(created.id, {
            native_session_id: 'ses_native_1',
        });
        const second = await dispatcher.prepare({
            resolved: (await resolver.resolve(ready.id)).resolved,
            mode: 'interactive',
            session: ready,
        });
        expect(second).toMatchObject({
            session_id: first.id,
            resumed_from: first.id,
        });
        expect(await runs.takeRequest(second.id)).toMatchObject({
            session_id: first.id,
            native_session_id: 'ses_native_1',
            workspaces: ready.workspaces,
        });
        expect((await sessions.read(first.id)).latest_run_id).toBe(second.id);
    });

    test('a resumed session inherits the original gpu acknowledgement', async () => {
        const home = await temporaryHome();
        const { dispatcher, runs, sessions, resolver } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const first = await dispatcher.prepare({
            resolved,
            mode: 'interactive',
            allowUncheckedGpu: true,
        });
        expect(await runs.takeRequest(first.id)).toMatchObject({
            allow_unchecked_gpu: true,
        });
        const ready = await sessions.update(first.id, {
            native_session_id: 'ses_native_1',
        });
        expect(ready.allow_unchecked_gpu).toBe(true);

        const second = await dispatcher.prepare({
            resolved: (await resolver.resolve(ready.id)).resolved,
            task: 'continue',
            mode: 'detached',
            session: ready,
        });
        expect(await runs.takeRequest(second.id)).toMatchObject({
            allow_unchecked_gpu: true,
        });
    });

    test('a session started without the acknowledgement does not gain it on resume', async () => {
        const home = await temporaryHome();
        const { dispatcher, runs, sessions, resolver } = open(home);
        const first = await dispatcher.prepare({
            resolved: await fixtureReference(home, 'opencode'),
            mode: 'interactive',
        });
        const ready = await sessions.update(first.id, {
            native_session_id: 'ses_native_1',
        });
        const second = await dispatcher.prepare({
            resolved: (await resolver.resolve(ready.id)).resolved,
            task: 'continue',
            mode: 'detached',
            session: ready,
        });
        expect((await runs.takeRequest(second.id)).allow_unchecked_gpu).toBeUndefined();
    });

    test('passes the configured API URL to the worker process', async () => {
        const home = await temporaryHome();
        RegistryClient.configureApiUrl('http://127.0.0.1:58021');
        try {
            const command = open(home).dispatcher.workerCommand(
                'wb_worker123456789012345678'
            );
            expect(command).toContain('__worker');
            expect(command.slice(-2)).toEqual(['--api-url', 'http://127.0.0.1:58021']);
        } finally {
            RegistryClient.configureApiUrl(undefined);
        }
    });

    test('gives a detached run exactly the environment it is dispatched with', async () => {
        const home = await temporaryHome();
        const { dispatcher } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const run = await dispatcher.prepare({
            resolved,
            task: 'inspect',
            mode: 'detached',
        });
        const output = join(home, 'environment.txt');
        dispatcher.workerCommand = () => ['/bin/sh', '-c', `env > "${output}"`];
        await dispatcher
            .dispatch({
                id: run.id,
                cwd: home,
                environment: { PATH: '/usr/bin:/bin', GIVEN: 'only-this' },
            })
            .catch(() => undefined);
        const lines = (await readFile(output, 'utf8')).split('\n');
        expect(lines).toContain('GIVEN=only-this');
        expect(lines).toContain(`WORKBENCH_HOME=${home}`);
        // Nothing of the dispatching process is merged back over it.
        expect(lines.some((line) => line.startsWith('HOME='))).toBe(false);
    });

    test('refuses to start a run while a worker of the earlier file layout is alive', async () => {
        const home = await temporaryHome();
        const { dispatcher, runs } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        // The shell stays the parent of sleep, so the old worker argv is its own.
        const worker = Bun.spawn([
            'sh',
            '-c',
            'sleep 30; true',
            '__worker',
            home,
            'wb_oldlayoutworker123456789',
        ]);
        try {
            const old = join(home, 'runs', 'wb_oldlayoutworker123456789');
            await mkdir(old, { recursive: true });
            await writeFile(
                join(old, 'run.json'),
                JSON.stringify({ status: 'running', pid: worker.pid })
            );

            await expect(
                dispatcher.prepare({
                    resolved,
                    mode: 'detached',
                    task: 'go',
                })
            ).rejects.toThrow('earlier version of Workbench is still active');
            expect(await runs.list()).toEqual([]);
        } finally {
            worker.kill();
        }
    });

    test('does not wait on the snapshot lease again when acquiring it timed out', async () => {
        const home = await temporaryHome();
        const { dispatcher } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const acquire = spyOn(SnapshotGuard.prototype, 'exclusive').mockRejectedValue(
            new Error('Timed out waiting for Workbench package snapshot')
        );
        const release = spyOn(CatalogWriter.prototype, 'releaseSnapshot');
        try {
            await expect(
                dispatcher.prepare({
                    resolved,
                    mode: 'detached',
                    task: 'go',
                })
            ).rejects.toThrow('Timed out waiting for Workbench package snapshot');
            expect(release).not.toHaveBeenCalled();
        } finally {
            acquire.mockRestore();
            release.mockRestore();
        }
    });

    test('rejects resuming a session with a different locked Workbench', async () => {
        const home = await temporaryHome();
        const { dispatcher, sessions } = open(home);
        const resolved = await fixtureReference(home, 'opencode');
        const first = await dispatcher.prepare({
            resolved,
            mode: 'interactive',
        });
        const session = await sessions.update(first.id, {
            native_session_id: 'ses_native_1',
        });
        const changed = await fixtureReference(home, 'pi');

        await expect(
            dispatcher.prepare({
                resolved: changed,
                mode: 'interactive',
                session,
            })
        ).rejects.toThrow('does not match the resolved Workbench package');
    });
});

async function temporaryHome() {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-runs-'));
    temporaryDirectories.push(directory);
    return directory;
}

function fixtureRun(
    store: RunStore,
    task = 'task',
    mode: 'foreground' | 'detached' = 'detached'
) {
    return store.create({
        metadata: {
            workbench: 'fixture-core',
            workbench_version: '0.1.0',
            runner: 'opencode',
            model: 'openrouter/openai/gpt-5.6-terra',
            workspace: '/workspace',
            mode,
        },
        request: {
            workbench_path: '/repo/.workbenches/core',
            workspace: '/workspace',
            task,
        },
    });
}

function event(
    id: string,
    sequence: number,
    type: 'run.started' | 'run.completed' | 'run.failed' | 'run.cancelled'
): WorkbenchEvent {
    return {
        protocol: 0,
        run_id: id,
        sequence,
        timestamp: '2026-08-18T00:00:00.000Z',
        type,
        runner: 'opencode',
        data: {},
    };
}

async function fixtureReference(
    home: string,
    runner: string
): Promise<ResolvedWorkbenchReference> {
    const repository = join(home, 'repository');
    const packageDirectory = join(repository, '.workbenches', 'core');
    await mkdir(packageDirectory, { recursive: true });
    await Promise.all([
        writeFile(
            join(packageDirectory, 'workbench.yml'),
            [
                'spec: 0',
                'version: 0.1.0',
                'name: fixture-core',
                `runner: ${runner}`,
                'model:',
                '  id: manifest/model',
                'instructions: ./instructions.md',
                'runtime: local',
                'skills: []',
                'tools: []',
                'mcps: []',
                'env: {}',
                '',
            ].join('\n')
        ),
        writeFile(join(packageDirectory, 'instructions.md'), '# Fixture\n'),
    ]);
    return {
        workspaceDirectory: repository,
        cleanup: async () => {},
        workbench: {
            manifestPath: join(packageDirectory, 'workbench.yml'),
            packageDirectory,
            repositoryDirectory: repository,
            instructionsPath: join(packageDirectory, 'instructions.md'),
            skills: [],
            manifest: {
                spec: 0,
                version: '0.1.0',
                name: 'fixture-core',
                runner,
                model: { id: 'manifest/model' },
                instructions: './instructions.md',
                skills: [],
                tools: [],
                mcps: [],
                env: {},
                runtime: 'local',
            },
        },
    };
}
