import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
    appendFile,
    mkdir,
    readFile,
    rename,
    stat,
    truncate,
    writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { WORKBENCH_EVENT_TYPES, type WorkbenchEvent } from '../runs/events.js';
import { RunStore } from '../runs/store.js';
import { WorkerPartProcesses } from './partprocesses.js';
import { isRecord } from './protocol.js';

export interface WorkerPartStatus {
    pid: number;
    runner: string;
    runtime: string;
    terminal: boolean;
    container?: boolean;
    process?: { pid: number; recorded: number; identity: string };
}

/** Non-secret durable observation and cancellation of a detached operation. */
export class WorkerPartState {
    readonly directory: string;
    readonly session: string;
    readonly eventId: string;
    /**
     * Labels this operation's containers. The home's cleanup removes containers
     * in its own scope that belong to no stored run, so these have their own.
     */
    readonly run: { id: string; scope: string };

    constructor(home: string, id: string) {
        this.session = /^wp_[a-f0-9]{64}$/.test(id)
            ? id
            : `wp_${createHash('sha256').update(id).digest('hex')}`;
        if (!/^wp_[a-f0-9]{64}$/.test(this.session))
            throw new Error('Invalid execution id');
        this.directory = join(home, 'executions', this.session.slice(3));
        this.eventId = `wb_${this.session.slice(3)}`;
        this.run = { id: this.eventId, scope: RunStore.scope(this.directory) };
    }

    async status(): Promise<WorkerPartStatus | undefined> {
        const text = await readFile(join(this.directory, 'state.json'), 'utf8').catch(
            () => undefined
        );
        if (!text) return undefined;
        const value: unknown = JSON.parse(text);
        if (
            !isRecord(value) ||
            typeof value.pid !== 'number' ||
            typeof value.runner !== 'string' ||
            typeof value.runtime !== 'string' ||
            typeof value.terminal !== 'boolean'
        )
            throw new Error('Invalid execution state');
        const identity = new WorkerPartProcesses().parse(value.process);
        return {
            pid: value.pid,
            runner: value.runner,
            runtime: value.runtime,
            terminal: value.terminal,
            ...(identity?.pid === value.pid ? { process: identity } : {}),
            ...(typeof value.container === 'boolean'
                ? { container: value.container }
                : {}),
        };
    }

    async save(status: WorkerPartStatus): Promise<void> {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = join(this.directory, `${crypto.randomUUID()}.tmp`);
        await writeFile(
            temporary,
            JSON.stringify({
                ...status,
                process:
                    status.process ?? new WorkerPartProcesses().capture(status.pid),
            }),
            { mode: 0o600 }
        );
        await rename(temporary, join(this.directory, 'state.json'));
    }

    async append(event: WorkbenchEvent): Promise<void> {
        const path = join(this.directory, 'events.ndjson');
        const size = await stat(path).then(
            (details) => details.size,
            () => 0
        );
        try {
            await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
        } catch (error) {
            await truncate(path, size).catch(() => undefined);
            throw error;
        }
    }

    async events(after: number): Promise<WorkbenchEvent[]> {
        const text = await readFile(
            join(this.directory, 'events.ndjson'),
            'utf8'
        ).catch(() => '');
        const events: WorkbenchEvent[] = [];
        const lines = text.split('\n');
        lines.pop();
        for (const line of lines.filter(Boolean)) {
            const value: unknown = JSON.parse(line);
            if (
                isRecord(value) &&
                value.protocol === 0 &&
                typeof value.run_id === 'string' &&
                typeof value.sequence === 'number' &&
                value.sequence > after &&
                typeof value.timestamp === 'string' &&
                typeof value.runner === 'string' &&
                typeof value.type === 'string'
            ) {
                // Only this engine's event writer produces this private journal.
                const type = WORKBENCH_EVENT_TYPES.find((type) => type === value.type);
                if (type)
                    events.push({
                        protocol: 0,
                        run_id: value.run_id,
                        sequence: value.sequence,
                        timestamp: value.timestamp,
                        runner: value.runner,
                        type,
                        data: value.data,
                    });
            }
        }
        return events;
    }

    async repair(): Promise<void> {
        const path = join(this.directory, 'events.ndjson');
        const bytes = await readFile(path).catch(() => undefined);
        if (bytes && bytes.at(-1) !== 10)
            await truncate(path, bytes.lastIndexOf(10) + 1);
    }

    async cancel(): Promise<void> {
        await writeFile(join(this.directory, 'cancel'), '', { mode: 0o600 });
    }

    async cancelled(): Promise<boolean> {
        return readFile(join(this.directory, 'cancel')).then(
            () => true,
            () => false
        );
    }

    commandProcess(pid: number): () => void {
        const identity = new WorkerPartProcesses().capture(pid);
        appendFileSync(
            join(this.directory, 'processes.ndjson'),
            `${JSON.stringify(identity ?? null)}\n`,
            {
                mode: 0o600,
            }
        );
        return () =>
            appendFileSync(join(this.directory, 'processes.ndjson'), `${-pid}\n`, {
                mode: 0o600,
            });
    }

    async commandProcesses(): Promise<number[]> {
        const text = await readFile(
            join(this.directory, 'processes.ndjson'),
            'utf8'
        ).catch(() => '');
        const active = new Set<number>();
        const processes = new WorkerPartProcesses();
        for (const line of text.split('\n').filter(Boolean)) {
            let value: unknown;
            try {
                value = JSON.parse(line);
            } catch {
                continue;
            }
            if (typeof value === 'number' && value < 0) active.delete(-value);
            const identity = processes.parse(value);
            if (processes.matches(identity) && identity) active.add(identity.pid);
        }
        return [...active];
    }
}
