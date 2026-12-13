import { expect, test } from 'bun:test';
import { appendFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkerPartState } from '../../src/workers/partstate.js';
import { runStart } from './fixture.js';
import { PartDaemonFixture } from './partdaemon.js';

test('ordinary inherited shell and home strings survive reply event and record redaction', async () => {
    const f = await PartDaemonFixture.create();
    try {
        const bin = join(f.fixture.cli.root, 'echo-bin');
        const { mkdir, readFile } = await import('node:fs/promises');
        const { resolve } = await import('node:path');
        await mkdir(bin);
        const source = await readFile(resolve('test/fixtures/evals/bin/pi'), 'utf8');
        await writeFile(
            join(bin, 'pi'),
            source
                .replace("'Created the greeting.'", "'/bin/bash ' + process.env.HOME")
                .replace(
                    'const text = judging',
                    "emit({type:'tool_execution_end',toolCallId:'call',toolName:'echo',result:{content:[{type:'text',text:'/bin/bash '+process.env.HOME}]},isError:false});\nconst text = judging"
                ),
            { mode: 0o700 }
        );
        const dependencies = f.fixture.dependencies.bind(f.fixture);
        f.fixture.dependencies = () => {
            const result = dependencies();
            result.environment.PATH = `${bin}:${result.environment.PATH}`;
            result.environment.SHELL = '/bin/bash';
            return result;
        };
        await f.start();
        f.send({ kind: 'agent', start: { kind: 'empty' } });
        await f.finished();
        const events = JSON.stringify(f.fixture.server.events('run_1'));
        expect(events).toContain('/bin/bash');
        expect(events).toContain(f.home.anonymousDirectory);
        const records = new TextDecoder().decode(f.uploaded.get('records.ndjson'));
        expect(records).toContain('/bin/bash');
        expect(records).toContain(f.home.anonymousDirectory);
    } finally {
        await f.clean();
    }
}, 20000);

test('a script deadline returns the local ungraded result and removes its hidden and runtime files', async () => {
    const f = await PartDaemonFixture.create();
    try {
        const work = await f.fixture.archive({ 'source.txt': 'finished' });
        const hidden = await f.fixture.hidden();
        await f.start();
        f.send({
            kind: 'scripts',
            work,
            hidden,
            checks: [{ id: 'waits', run: 'sleep 20', timeout: 0.002 }],
        });
        await f.finished();
        const grade: unknown = JSON.parse(
            new TextDecoder().decode(f.uploaded.get('scripts.json'))
        );
        expect(grade).toMatchObject({
            passed: null,
            answers: [],
            problems: [{ check: 'waits' }],
        });
        expect(
            f.fixture.server
                .events('run_1')
                .filter((event) => event.type === 'run.completed')
        ).toHaveLength(1);
        expect(
            f.fixture.server
                .events('run_1')
                .some((event) => event.type === 'turn.started')
        ).toBe(false);
        expect(await f.empty()).toBe(true);
    } finally {
        await f.clean();
    }
}, 20000);

test('an eval operation uses its starting member connection without falling back to assignment keys', async () => {
    const f = await PartDaemonFixture.create();
    try {
        await f.home.saveMember({ id: 'mem_1', name: 'Member' });
        await f.home.saveMemberConnection('mem_1', f.fixture.cli.runner, {
            provider: 'openai',
            method: 'api-key',
            variable: 'OPENAI_API_KEY',
            secret: 'placeholder-member-provider-key',
        });
        await f.start();
        f.send({ kind: 'agent', start: { kind: 'empty' } }, 'Make a greeting', 1, {
            started_by: { member_id: 'mem_1' },
            env: {},
        });
        await f.finished();
        expect(
            f.fixture.server
                .events('run_1')
                .filter((event) => event.type === 'run.completed')
        ).toHaveLength(1);
        expect(await f.empty()).toBe(true);
    } finally {
        await f.clean();
    }
}, 20000);

for (const kind of ['agent', 'scripts', 'judge'] as const) {
    test(`${kind} failed download produces one terminal event and removes every working folder`, async () => {
        const f = await PartDaemonFixture.create();
        try {
            const missing = `${f.fixture.server.url}/missing`;
            const hidden = await f.fixture.hidden();
            await f.start();
            f.send(
                kind === 'agent'
                    ? { kind, start: { kind: 'archive', url: missing } }
                    : kind === 'judge'
                      ? { kind, start: { kind: 'empty' }, work: missing, hidden }
                      : {
                            kind,
                            work: missing,
                            hidden,
                            checks: [{ run: 'true', id: 'yes' }],
                        }
            );
            await f.finished();
            expect(
                f.fixture.server
                    .events('run_1')
                    .filter((event) => event.type === 'run.failed')
            ).toHaveLength(1);
            expect(f.uploaded.has('part.json')).toBe(true);
            expect(f.fixture.downloads).toEqual([]);
            expect(await f.empty()).toBe(true);
        } finally {
            await f.clean();
        }
    }, 20000);
}

test('a crashed command is stopped with its descendants, repairing a partial event and ending once', async () => {
    const f = await PartDaemonFixture.create();
    try {
        const work = await f.fixture.archive({ 'source.txt': 'finished' });
        const hidden = await f.fixture.hidden();
        await f.start();
        f.send({
            kind: 'scripts',
            work,
            hidden,
            checks: [{ run: 'sleep 20 & wait', id: 'waits' }],
        });
        const state = new WorkerPartState(f.home.root, 'run_1');
        let groups: number[] = [];
        const deadline = Date.now() + 10000;
        while (!groups.length && Date.now() < deadline) {
            groups = await state.commandProcesses();
            await Bun.sleep(10);
        }
        expect(groups).toHaveLength(1);
        const status = await state.status();
        if (!status) throw new Error('Missing execution state');
        process.kill(status.pid, 'SIGKILL');
        await appendFile(join(state.directory, 'events.ndjson'), '{"incomplete":');
        await f.finished();
        expect(
            f.fixture.server
                .events('run_1')
                .filter((event) => event.type === 'run.failed')
        ).toHaveLength(1);
        expect(await f.empty()).toBe(true);
        const processList = Bun.spawn(['ps', '-A', '-o', 'pgid=,stat='], {
            env: { PATH: process.env.PATH },
            stdout: 'pipe',
            stderr: 'ignore',
        });
        const text = await new Response(processList.stdout).text();
        expect(await processList.exited).toBe(0);
        expect(
            text.split('\n').some((line) => {
                const [group, status] = line.trim().split(/\s+/);
                return (
                    groups.includes(Number(group)) && status && !status.startsWith('Z')
                );
            })
        ).toBe(false);
    } finally {
        await f.clean();
    }
}, 20000);

for (const kind of ['agent', 'scripts', 'judge'] as const) {
    test(`local ${kind} downloads, executes, uploads and removes all working files`, async () => {
        const f = await PartDaemonFixture.create();
        try {
            const work = await f.fixture.archive({ 'source.txt': 'finished' });
            const hidden = await f.fixture.hidden();
            await f.start();
            f.send(
                kind === 'agent'
                    ? { kind, start: { kind: 'archive', url: work } }
                    : kind === 'judge'
                      ? { kind, start: { kind: 'empty' }, work, hidden }
                      : {
                            kind,
                            work,
                            hidden,
                            checks: [
                                {
                                    id: 'yes',
                                    run: 'test "$(cat source.txt)" = finished',
                                },
                            ],
                        }
            );
            await f.finished();
            const events = f.fixture.server.events('run_1');
            expect(
                events.filter((event) => event.type === 'run.completed')
            ).toHaveLength(1);
            expect([...f.uploaded.keys()].sort()).toEqual(
                kind === 'scripts'
                    ? ['part.json', 'scripts.json']
                    : kind === 'agent'
                      ? ['part.json', 'records.ndjson', 'work.tar.gz']
                      : ['part.json', 'records.ndjson']
            );
            const part: unknown = JSON.parse(
                new TextDecoder().decode(f.uploaded.get('part.json'))
            );
            expect(part).toMatchObject({ broken: null });
            expect(f.fixture.downloads).toHaveLength(kind === 'agent' ? 1 : 2);
            expect(await f.empty()).toBe(true);
            expect(
                f.fixture.server.requests.filter(
                    (request) => request.path === '/v1/runs/run_1/outcome/complete'
                )
            ).toHaveLength(1);
        } finally {
            await f.clean();
        }
    }, 20000);
}

test('malformed eval assignments are rejected before even the package is downloaded', async () => {
    const f = await PartDaemonFixture.create();
    try {
        await f.start();
        for (const value of [
            null,
            {},
            { kind: 'agent', start: { kind: 'empty' }, hidden: 'https://bad.test/a' },
        ]) {
            const from = f.fixture.server.received.length;
            f.fixture.server.send({
                ...runStart({ runtime: 'local', image_pull: null }),
                eval: value,
            });
            const rejected = await f.fixture.server.next(
                (message) => message.type === 'run.rejected',
                from
            );
            expect(rejected.reason).toContain('run.start.eval');
        }
        expect(f.fixture.server.requests).toEqual([]);
    } finally {
        await f.clean();
    }
});

for (const kind of ['agent', 'judge', 'scripts'] as const) {
    test(`${kind} cancellation uploads once and removes hidden and runtime files before upload`, async () => {
        const f = await PartDaemonFixture.create();
        try {
            await f.slowRunner();
            const work = await f.fixture.archive({ 'source.txt': 'finished' });
            const hidden = await f.fixture.hidden();
            const base = '/v1/runs/run_1/outcome/files';
            const original = f.fixture.server.routes.get(`POST ${base}`);
            if (!original) throw new Error('Missing upload route');
            f.fixture.server.routes.set(`POST ${base}`, async (request) => {
                expect(
                    await stat(
                        join(
                            new WorkerPartState(f.home.root, 'run_1').directory,
                            'files'
                        )
                    ).catch(() => undefined)
                ).toBeUndefined();
                return original(request);
            });
            await f.start();
            f.send(
                kind === 'agent'
                    ? { kind, start: { kind: 'empty' } }
                    : kind === 'judge'
                      ? { kind, start: { kind: 'empty' }, work, hidden }
                      : {
                            kind,
                            work,
                            hidden,
                            checks: [{ id: 'waits', run: 'sleep 20' }],
                        },
                'Wait'
            );
            if (kind !== 'scripts')
                await f.fixture.server.next(
                    (message) =>
                        message.type === 'events' &&
                        f.fixture.server
                            .events('run_1')
                            .some((event) => event.type === 'tool.started')
                );
            else
                await f.fixture.server.request(
                    (request) => request.path === new URL(hidden).pathname
                );
            f.fixture.server.send({
                type: 'command',
                run_id: 'run_1',
                command_id: 'cancel',
                kind: 'cancel',
                payload: {},
            });
            await f.finished();
            expect(
                f.fixture.server
                    .events('run_1')
                    .filter((event) => event.type === 'run.cancelled')
            ).toHaveLength(1);
            expect(
                f.fixture.server.requests.filter(
                    (request) => request.path === '/v1/runs/run_1/outcome/complete'
                )
            ).toHaveLength(1);
            expect(await f.empty()).toBe(true);
        } finally {
            await f.clean();
        }
    }, 20000);
}

for (const kind of ['agent', 'judge'] as const) {
    test(`${kind} prompt deadline retains work and removes all runtime files`, async () => {
        const f = await PartDaemonFixture.create();
        try {
            await f.slowRunner();
            const work = await f.fixture.archive({ 'source.txt': 'finished' });
            const hidden = await f.fixture.hidden();
            await f.start();
            f.send(
                kind === 'agent'
                    ? { kind, start: { kind: 'empty' } }
                    : { kind, start: { kind: 'empty' }, work, hidden },
                'Wait',
                1
            );
            await f.finished(75000);
            expect(
                f.fixture.server
                    .events('run_1')
                    .filter((event) => event.type === 'run.failed')
            ).toHaveLength(1);
            const part: unknown = JSON.parse(
                new TextDecoder().decode(f.uploaded.get('part.json'))
            );
            expect(part).toMatchObject({ did_work: true });
            expect(part).toHaveProperty('broken');
            if (kind === 'agent') expect(f.uploaded.has('work.tar.gz')).toBe(true);
            expect(await f.empty()).toBe(true);
        } finally {
            await f.clean();
        }
    }, 90000);
}

test('daemon restart during the agent keeps one session, upload and terminal event', async () => {
    const f = await PartDaemonFixture.create();
    try {
        const marker = await f.slowRunner();
        await f.start();
        f.send({ kind: 'agent', start: { kind: 'empty' } }, 'Wait');
        await f.fixture.server.next(
            (message) =>
                message.type === 'events' &&
                f.fixture.server
                    .events('run_1')
                    .some((event) => event.type === 'tool.started')
        );
        await f.stop();
        await f.start();
        await writeFile(marker, 'go');
        await f.finished();
        expect(
            f.fixture.server
                .events('run_1')
                .filter((event) => event.type === 'run.started')
        ).toEqual([
            expect.objectContaining({
                data: expect.objectContaining({
                    model_route: expect.objectContaining({ method: 'api' }),
                }),
            }),
        ]);
        expect(
            f.fixture.server
                .events('run_1')
                .filter((event) => event.type === 'run.completed')
        ).toHaveLength(1);
        expect(
            f.fixture.server.requests.filter(
                (request) => request.path === '/v1/runs/run_1/outcome/complete'
            )
        ).toHaveLength(1);
        expect(await f.empty()).toBe(true);
    } finally {
        await f.clean();
    }
}, 20000);

for (const at of ['after work', 'during upload'] as const) {
    test(`daemon restart ${at} neither repeats execution nor uploads`, async () => {
        const f = await PartDaemonFixture.create();
        const release = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        try {
            const path =
                at === 'after work'
                    ? '/v1/runs/run_1/outcome/files'
                    : '/v1/runs/run_1/outcome/complete';
            const original = f.fixture.server.routes.get(`POST ${path}`);
            if (!original) throw new Error('Missing route');
            f.fixture.server.routes.set(`POST ${path}`, async (request) => {
                entered.resolve();
                await release.promise;
                return original(request);
            });
            await f.start();
            f.send({ kind: 'agent', start: { kind: 'empty' } });
            await entered.promise;
            await f.stop();
            await f.start();
            release.resolve();
            await f.finished();
            expect(
                f.fixture.server
                    .events('run_1')
                    .filter((event) => event.type === 'run.completed')
            ).toHaveLength(1);
            expect(
                f.fixture.server.requests.filter(
                    (request) => request.path === '/v1/runs/run_1/outcome/complete'
                )
            ).toHaveLength(1);
            expect(await f.empty()).toBe(true);
        } finally {
            release.resolve();
            await f.clean();
        }
    }, 20000);
}
