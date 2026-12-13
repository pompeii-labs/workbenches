import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { EvalFolder } from '../evals/folder.js';
import { ProcessTree } from '../processes/tree.js';
import { RunEvents, type WorkbenchEvent } from '../runs/events.js';
import type { DockerRunContainers } from '../runtimes/docker/liveness.js';
import type { WorkerLaunch } from './contracts.js';
import { WorkerPartProcesses } from './partprocesses.js';
import { WorkerPartState } from './partstate.js';
import type { RunStart } from './protocol.js';

/** Supervises detached operations independently of the daemon's connection and lifetime. */
export class WorkerParts {
    constructor(
        private readonly home: string,
        private readonly api: string,
        private readonly containers?: Pick<DockerRunContainers, 'exists' | 'remove'>,
        private readonly entry = Bun.main
    ) {}

    owns(session: string): boolean {
        return /^wp_[a-f0-9]{64}$/.test(session);
    }

    async launch(
        start: RunStart,
        reference: string,
        environment: Record<string, string | undefined>,
        connection: string | undefined,
        launch: WorkerLaunch
    ): Promise<string> {
        launch.signal.throwIfAborted();
        const state = new WorkerPartState(this.home, start.run_id);
        await state.save({
            pid: 0,
            runner: 'unknown',
            runtime: start.runtime,
            terminal: false,
        });
        const args = ['__worker-part', this.home, this.api];
        const command = basename(process.execPath).startsWith('bun')
            ? [this.entry, ...args]
            : args;
        const child = spawn(process.execPath, command, {
            cwd: state.directory,
            env: environment,
            detached: true,
            stdio: ['pipe', 'ignore', 'ignore'],
        });
        const launched = new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
            child.stdin.once('error', reject);
        });
        child.stdin.end(
            JSON.stringify({ start, reference, connection: connection ?? null })
        );
        const stop = () => {
            if (child.pid && child.exitCode === null && child.signalCode === null)
                new ProcessTree().stop(child.pid);
        };
        launch.signal.addEventListener('abort', stop, { once: true });
        child.once('exit', () => launch.signal.removeEventListener('abort', stop));
        try {
            if (launch.signal.aborted) stop();
            await launched;
            child.unref();
            const deadline = Date.now() + 15000;
            while (!(await state.status())?.pid) {
                launch.signal.throwIfAborted();
                if (child.exitCode !== null || Date.now() > deadline)
                    throw new Error('Execution process did not start');
                await Bun.sleep(10);
            }
            launch.signal.throwIfAborted();
            return state.session;
        } catch (error) {
            stop();
            if (child.pid && child.exitCode === null && child.signalCode === null)
                await new Promise<void>((resolve) =>
                    child.once('exit', () => resolve())
                );
            throw error;
        }
    }

    async events(session: string, after: number): Promise<WorkbenchEvent[]> {
        await this.active(session);
        return new WorkerPartState(this.home, session).events(after);
    }

    async active(session: string): Promise<boolean> {
        const state = new WorkerPartState(this.home, session);
        const status = await state.status();
        if (!status || status.terminal) return false;
        if (new WorkerPartProcesses().part(status.process, this.home, this.api))
            return true;
        await this.fail(session, 'Execution process stopped before finishing');
        return false;
    }

    async fail(session: string, reason: string): Promise<void> {
        const state = new WorkerPartState(this.home, session);
        const status = await state.status();
        if (!status || status.terminal) return;
        const owned = new WorkerPartProcesses().part(
            status.process,
            this.home,
            this.api
        );
        if (owned) new ProcessTree().stop(status.pid);
        for (const group of [
            ...(owned ? [status.pid] : []),
            ...(await state.commandProcesses()),
        ]) {
            if (group <= 0) continue;
            try {
                process.kill(-group, 'SIGKILL');
            } catch (error) {
                if (
                    !error ||
                    typeof error !== 'object' ||
                    !('code' in error) ||
                    error.code !== 'ESRCH'
                )
                    throw error;
            }
        }
        try {
            await this.release(session);
        } catch (error) {
            reason = `${reason}; cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        await state.repair();
        const events = await state.events(0);
        if (
            !events.some((event) =>
                ['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)
            )
        )
            await new RunEvents({
                runId: state.eventId,
                runner: status.runner,
                initialSequence: events.at(-1)?.sequence ?? 0,
                onEvent: (event) => state.append(event),
            }).emit('run.failed', { message: reason });
        await state.save({ ...status, terminal: true });
    }

    cancel(session: string): Promise<void> {
        return new WorkerPartState(this.home, session).cancel();
    }

    async containerExists(session: string): Promise<boolean | undefined> {
        const state = new WorkerPartState(this.home, session);
        if (!(await state.status())?.container) return undefined;
        return this.containers?.exists(state.run.id);
    }

    async release(id: string): Promise<void> {
        const state = new WorkerPartState(this.home, id);
        let failure: unknown;
        for (const cleanup of [
            async () => {
                if ((await state.status())?.runtime === 'docker')
                    await this.containers?.remove(state.run.id);
            },
            () => new EvalFolder(join(state.directory, 'files')).remove(),
            () => new EvalFolder(join(state.directory, 'output')).remove(),
            () => rm(join(state.directory, 'processes.ndjson'), { force: true }),
        ]) {
            try {
                await cleanup();
            } catch (error) {
                failure ??= error;
            }
        }
        if (failure) throw failure;
    }
}
