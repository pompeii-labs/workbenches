import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { ProcessProbe } from '../processes/probe.js';
import { isRecord } from './protocol.js';

interface ProcessIdentity {
    pid: number;
    recorded: number;
    identity: string;
}

/** A persisted pid is usable only during the same boot and process lifetime. */
export class WorkerPartProcesses {
    private readonly probe = new ProcessProbe();

    capture(pid: number): ProcessIdentity | undefined {
        const identity = this.identity(pid);
        return identity ? { pid, recorded: Date.now(), identity } : undefined;
    }

    parse(value: unknown): ProcessIdentity | undefined {
        if (
            !isRecord(value) ||
            !Number.isSafeInteger(value.pid) ||
            typeof value.pid !== 'number' ||
            value.pid <= 0 ||
            typeof value.recorded !== 'number' ||
            !Number.isFinite(value.recorded) ||
            typeof value.identity !== 'string'
        )
            return undefined;
        return { pid: value.pid, recorded: value.recorded, identity: value.identity };
    }

    matches(value: ProcessIdentity | undefined): boolean {
        return (
            !!value &&
            value.recorded >= Date.now() - uptime() * 1000 &&
            value.identity === this.identity(value.pid)
        );
    }

    part(value: ProcessIdentity | undefined, home: string, api: string): boolean {
        return (
            this.matches(value) &&
            !!this.probe
                .command(value?.pid ?? 0)
                ?.endsWith(` __worker-part ${home} ${api}`)
        );
    }

    private identity(pid: number): string | undefined {
        if (!this.probe.alive(pid)) return undefined;
        try {
            let start: string;
            if (process.platform === 'linux') {
                const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
                start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
            } else {
                const result = Bun.spawnSync(
                    ['ps', '-o', 'lstart=', '-p', String(pid)],
                    { stdout: 'pipe', stderr: 'ignore', timeout: 2000 }
                );
                if (result.exitCode !== 0) return undefined;
                start = result.stdout.toString().trim();
            }
            return start
                ? createHash('sha256').update(`${pid}\0${start}`).digest('hex')
                : undefined;
        } catch {
            return undefined;
        }
    }
}
