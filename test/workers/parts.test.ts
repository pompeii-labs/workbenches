import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalFolder } from '../../src/evals/folder.js';
import { ProcessProbe } from '../../src/processes/probe.js';
import { RunStore } from '../../src/runs/store.js';
import { DockerManagedContainers } from '../../src/runtimes/docker/containers.js';
import { WorkerParts } from '../../src/workers/parts.js';
import { WorkerPartState } from '../../src/workers/partstate.js';
import { parseServerMessage } from '../../src/workers/protocol.js';
import { runStart } from './fixture.js';

test('a tracked command keeps its lifetime identity across exec', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
    const state = new WorkerPartState(home, 'exec');
    const child = spawn('sh', ['-c', 'read line; exec sleep 30'], {
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
        if (!child.pid) throw new Error('Missing fixture pid');
        await state.save({ pid: 0, runner: 'pi', runtime: 'local', terminal: false });
        state.commandProcess(child.pid);
        child.stdin.end('go\n');
        const deadline = Date.now() + 5000;
        while (
            !new ProcessProbe().command(child.pid)?.startsWith('sleep') &&
            Date.now() < deadline
        )
            await Bun.sleep(10);
        expect(new ProcessProbe().command(child.pid)).toContain('sleep');
        expect(await state.commandProcesses()).toEqual([child.pid]);
    } finally {
        child.kill('SIGKILL');
        await exited;
        await new EvalFolder(home).remove();
    }
});

for (const operation of ['active', 'fail'] as const) {
    test(`a reused live pid survives ${operation} as an execution and command`, async () => {
        const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
        const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
        const exited = new Promise<void>((resolve) =>
            child.once('exit', () => resolve())
        );
        const state = new WorkerPartState(home, 'reused');
        try {
            if (!child.pid) throw new Error('Missing fixture pid');
            await state.save({
                pid: child.pid,
                runner: 'pi',
                runtime: 'local',
                terminal: false,
            });
            await writeFile(
                join(state.directory, 'processes.ndjson'),
                `${child.pid}\n`
            );
            const parts = new WorkerParts(home, 'https://api.example.test');
            if (operation === 'active')
                expect(await parts.active(state.session)).toBe(false);
            else await parts.fail(state.session, 'Stale assignment');
            expect(new ProcessProbe().alive(child.pid)).toBe(true);
            expect(await state.status()).toMatchObject({ terminal: true });
            expect((await state.events(0)).map((event) => event.type)).toEqual([
                'run.failed',
            ]);
        } finally {
            child.kill('SIGKILL');
            await exited;
            await new EvalFolder(home).remove();
        }
    });
}

test('process records from before this boot never grant ownership', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
    const entry = join(home, 'entry.ts');
    await writeFile(entry, 'await Bun.sleep(30000);');
    const api = 'https://api.example.test';
    const child = spawn(process.execPath, [entry, '__worker-part', home, api], {
        detached: true,
        stdio: 'ignore',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const state = new WorkerPartState(home, 'old-boot');
    try {
        if (!child.pid) throw new Error('Missing fixture pid');
        await state.save({
            pid: child.pid,
            runner: 'pi',
            runtime: 'local',
            terminal: false,
        });
        const status = await state.status();
        if (!status?.process) throw new Error('Missing fixture process identity');
        await writeFile(
            join(state.directory, 'state.json'),
            JSON.stringify({
                ...status,
                process: { ...status.process, recorded: 1 },
            })
        );
        await writeFile(
            join(state.directory, 'processes.ndjson'),
            `${JSON.stringify({ ...status.process, recorded: 1 })}\n`
        );
        expect(await new WorkerParts(home, api).active(state.session)).toBe(false);
        expect(new ProcessProbe().alive(child.pid)).toBe(true);
        expect(await state.status()).toMatchObject({ terminal: true });
    } finally {
        child.kill('SIGKILL');
        await exited;
        await new EvalFolder(home).remove();
    }
});

test('a failed container removal still clears private folders and records one terminal failure', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
    const state = new WorkerPartState(home, 'assigned');
    const parts = new WorkerParts(home, 'https://api.example.test', {
        exists: async () => false,
        remove: async () => {
            throw new Error('Container cleanup unavailable');
        },
    });
    try {
        await state.save({ pid: 0, runner: 'pi', runtime: 'docker', terminal: false });
        await mkdir(join(state.directory, 'files'));
        await mkdir(join(state.directory, 'output'));
        await parts.fail(state.session, 'Execution stopped');
        await parts.fail(state.session, 'Repeated observation');
        expect(await state.status()).toMatchObject({ terminal: true });
        const events = await state.events(0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            type: 'run.failed',
            data: {
                message:
                    'Execution stopped; cleanup failed: Container cleanup unavailable',
            },
        });
        expect(
            await stat(join(state.directory, 'files')).catch(() => undefined)
        ).toBeUndefined();
        expect(
            await stat(join(state.directory, 'output')).catch(() => undefined)
        ).toBeUndefined();
    } finally {
        await new EvalFolder(home).remove();
    }
});

test('cancellation while the detached process is starting stops that process before releasing its files', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
    const marker = join(home, 'started');
    const entry = join(home, 'entry.ts');
    const controller = new AbortController();
    try {
        await writeFile(
            entry,
            `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
await Bun.sleep(20000);`
        );
        const start = parseServerMessage(
            JSON.stringify(
                runStart({
                    runtime: 'local',
                    image_pull: null,
                    eval: { kind: 'agent', start: { kind: 'empty' } },
                })
            )
        );
        if (start?.type !== 'run.start') throw new Error('Missing assignment');
        const parts = new WorkerParts(
            home,
            'https://api.example.test',
            undefined,
            entry
        );
        const running = parts.launch(
            start,
            'example',
            { PATH: process.env.PATH },
            undefined,
            {
                signal: controller.signal,
                step: () => {},
            }
        );
        void running.catch(() => {});
        let pid: number | undefined;
        const deadline = Date.now() + 5000;
        while (!pid && Date.now() < deadline) {
            pid = await readFile(marker, 'utf8').then(Number, () => undefined);
            await Bun.sleep(10);
        }
        expect(pid).toBeGreaterThan(0);
        controller.abort(new Error('Startup cancelled'));
        await expect(running).rejects.toThrow('Startup cancelled');
        expect(new ProcessProbe().alive(pid ?? 0)).toBe(false);
        await parts.release(start.run_id);
    } finally {
        controller.abort();
        await new EvalFolder(home).remove();
    }
});

test('container liveness is checked only during native execution, never downloads or upload', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-operation-'));
    const state = new WorkerPartState(home, 'assigned');
    const calls: string[] = [];
    const parts = new WorkerParts(home, 'https://api.example.test', {
        exists: async (id) => {
            calls.push(id);
            return false;
        },
        remove: async () => {},
    });
    try {
        const status = {
            pid: process.pid,
            runner: 'pi',
            runtime: 'docker',
            terminal: false,
        };
        await state.save(status);
        expect(await parts.containerExists(state.session)).toBeUndefined();
        await state.save({ ...status, container: true });
        expect(await parts.containerExists(state.session)).toBe(false);
        await state.save({ ...status, container: false });
        expect(await parts.containerExists(state.session)).toBeUndefined();
        expect(calls).toEqual([state.run.id]);
        expect(DockerManagedContainers.labels(state.run)).toContain(
            `dev.workbenches.run=${state.run.id}`
        );
        expect(state.run.scope).not.toBe(RunStore.scope(home));
        expect(parts.owns('wb_ordinarysession123456789')).toBe(false);
        expect(parts.owns('wp_ordinary')).toBe(false);
        await expect(parts.release('wp_ordinary')).resolves.toBeUndefined();
    } finally {
        await new EvalFolder(home).remove();
    }
});
