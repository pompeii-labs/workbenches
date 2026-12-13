import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { RunnerRegistry } from '../../../src/runners/registry.js';
import type {
    DaytonaClient,
    DaytonaClock,
    DaytonaCreateOptions,
    DaytonaRuntimeDependencies,
    DaytonaSandbox,
    DaytonaSandboxInfo,
    DaytonaSignedPreviewUrl,
    DaytonaSnapshot,
    DaytonaSnapshotOptions,
} from '../../../src/runtimes/daytona/contracts.js';
import type { LogOutput } from '../../../src/runtimes/daytona/follow.js';
import { DaytonaRuntimeProvider } from '../../../src/runtimes/daytona/provider.js';
import {
    DaytonaSnapshotCooldownError,
    DaytonaSnapshotLimitError,
} from '../../../src/runtimes/daytona/transport.js';
import { identityCommand } from '../../../src/runtimes/remote/directories.js';
import { DiskTransfer } from '../../../src/runtimes/remote/disk/transfer.js';
import type {
    RemoteCommand,
    RemoteCommandOptions,
} from '../../../src/runtimes/remote/process.js';
import type { RemoteRunOptions } from '../../../src/runtimes/remote/runtime.js';
import { SandboxTools } from '../../../src/runtimes/sandboxtools.js';
import { RuntimeSecretStore } from '../../../src/runtimes/secrets.js';
import { DiskAssetSource } from '../../../src/runtimes/staging/disk.js';
import { TransferRules } from '../../../src/runtimes/staging/rules.js';
import type {
    ResolvedWorkbench,
    WorkbenchRequirements,
    WorkbenchRuntimeConfig,
} from '../../../src/types.js';

const temporaryDirectories: string[] = [];
export const disk = new DiskAssetSource();
export const rules = new TransferRules('Daytona');

/** Registers a directory for `cleanTemporaryDirectories`. */
export function track(directory: string): string {
    temporaryDirectories.push(directory);
    return directory;
}

export async function cleanTemporaryDirectories(): Promise<void> {
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true }))
    );
}

/** A clock that never waits. It records every delay it was asked for. */
export class FakeClock implements DaytonaClock {
    readonly delays: number[] = [];

    constructor(public time = new Date('2026-09-30T12:00:00.000Z')) {}

    now(): Date {
        return this.time;
    }

    async sleep(milliseconds: number): Promise<void> {
        this.delays.push(milliseconds);
    }
}

/** A key and a connector that always hand back `client`. */
export function connection(client: DaytonaClient | undefined) {
    return {
        keys: client ? { key: () => 'fixture-key' } : RuntimeSecretStore,
        connector: {
            open: () => {
                if (!client) throw new Error('No Daytona client in this test');
                return client;
            },
        },
    };
}

/**
 * The provider as the registry wires it: disk files and disk transfer. With a
 * `client`, a fake connector hands it out for any key. Without one, the saved
 * key is looked up and no client can be opened.
 */
export function daytonaProvider({
    client,
    ...dependencies
}: Partial<DaytonaRuntimeDependencies> & { client?: DaytonaClient } = {}) {
    return new DaytonaRuntimeProvider({
        transfer: new DiskTransfer(disk, disk, rules),
        assets: disk,
        clock: new FakeClock(),
        ...connection(client),
        ...dependencies,
    });
}

export async function readFirstChunk(
    stream: ReadableStream<Uint8Array>
): Promise<string> {
    const reader = stream.getReader();
    const chunk = await reader.read();
    reader.releaseLock();
    return new TextDecoder().decode(chunk.value);
}

/** The digest the fake client resolves every unpinned image reference to. */
export const fakeDigest = `sha256:${'d'.repeat(64)}`;

export class FakeClient implements DaytonaClient {
    readonly sandbox = new FakeSandbox();
    readonly createOptions: DaytonaCreateOptions[] = [];
    readonly digestRequests: string[] = [];
    /** Snapshots Daytona knows, by name. */
    readonly snapshots = new Map<string, DaytonaSnapshot>();
    readonly snapshotOptions: DaytonaSnapshotOptions[] = [];
    readonly deletedSnapshots: string[] = [];
    /** The state a snapshot this client creates starts in. */
    createdSnapshotState = 'active';
    /** What each lookup of an existing snapshot changes about it first, in order. */
    snapshotProgress: Array<Partial<DaytonaSnapshot>> = [];
    private createdSnapshots = 0;

    async imageDigest(reference: string): Promise<string> {
        this.digestRequests.push(reference);
        return reference.split('@')[1] ?? fakeDigest;
    }

    /**
     * How many usable snapshots Daytona allows. A create or an activation past
     * it fails as Daytona's does.
     */
    snapshotLimit = Number.POSITIVE_INFINITY;

    private usable(): number {
        return [...this.snapshots.values()].filter(
            (snapshot) =>
                !['inactive', 'error', 'build_failed'].includes(snapshot.state)
        ).length;
    }

    private limitReached(): DaytonaSnapshotLimitError | undefined {
        return this.usable() >= this.snapshotLimit
            ? new DaytonaSnapshotLimitError(
                  `Daytona API POST /api/snapshots failed with 400: {"message":"Snapshot quota exceeded. Maximum allowed: ${this.snapshotLimit}"}`
              )
            : undefined;
    }

    async createSnapshot(options: DaytonaSnapshotOptions): Promise<DaytonaSnapshot> {
        this.snapshotOptions.push(options);
        const existing = this.snapshots.get(options.name);
        if (existing) return { ...existing };
        const refusal = this.limitReached();
        if (refusal) throw refusal;
        const snapshot = {
            name: options.name,
            id: `snapshot-${++this.createdSnapshots}`,
            state: this.createdSnapshotState,
        };
        this.snapshots.set(options.name, snapshot);
        return { ...snapshot };
    }

    async getSnapshot(name: string): Promise<DaytonaSnapshot | undefined> {
        const snapshot = this.snapshots.get(name);
        if (!snapshot) return undefined;
        Object.assign(snapshot, this.snapshotProgress.shift());
        return { ...snapshot };
    }

    async deleteSnapshot(name: string): Promise<void> {
        this.deletedSnapshots.push(name);
        this.snapshots.delete(name);
    }

    readonly activatedSnapshots: string[] = [];

    /** Snapshots Daytona deactivated too recently to activate again. */
    readonly coolingSnapshots = new Set<string>();

    async activateSnapshot(name: string): Promise<void> {
        this.activatedSnapshots.push(name);
        if (this.coolingSnapshots.has(name)) {
            throw new DaytonaSnapshotCooldownError(
                'Daytona API POST /api/snapshots/snapshot-old/activate failed with 400: {"message":"Snapshot deactivation is still in progress. Please try again in a few minutes."}'
            );
        }
        const refusal = this.limitReached();
        if (refusal) throw refusal;
    }

    async listSnapshots(): Promise<DaytonaSnapshot[]> {
        const used = (snapshot: DaytonaSnapshot) =>
            snapshot.lastUsedAt?.getTime() ?? Number.POSITIVE_INFINITY;
        return [...this.snapshots.values()]
            .sort((a, b) => used(a) - used(b))
            .map((snapshot) => ({ ...snapshot }));
    }

    readonly deactivatedSnapshots: string[] = [];

    async deactivateSnapshot(name: string): Promise<void> {
        this.deactivatedSnapshots.push(name);
        const snapshot = this.snapshots.get(name);
        if (snapshot) snapshot.state = 'inactive';
    }
    readonly deleted: string[] = [];
    /** Every delete attempt fails with this until `deleteFailures` have failed. */
    deleteFailure: Error | undefined;
    deleteFailures = Number.POSITIVE_INFINITY;
    deleteAttempts = 0;
    /** Daytona no longer knows the sandbox. */
    missing = false;
    /** Lifecycle requests other than create and delete, in order. */
    readonly lifecycle: string[] = [];
    /** The lifecycle request that fails, by name, such as `stop`. */
    lifecycleFailure: string | undefined;

    async createSandbox(options: DaytonaCreateOptions): Promise<DaytonaSandbox> {
        this.createOptions.push(options);
        return this.sandbox;
    }

    async listSandboxes() {
        return [];
    }

    async getSandbox() {
        return this.missing ? undefined : this.sandbox;
    }

    async deleteSandbox(id: string): Promise<void> {
        this.deleteAttempts++;
        if (this.deleteFailure && this.deleteFailures > 0) {
            this.deleteFailures--;
            throw this.deleteFailure;
        }
        this.deleted.push(id);
    }

    async startSandbox(id: string): Promise<DaytonaSandbox> {
        this.record('start', id);
        this.sandbox.state = 'started';
        return this.sandbox;
    }

    async stopSandbox(id: string): Promise<void> {
        this.record('stop', id);
        this.sandbox.state = 'stopped';
    }

    async setSandboxTtl(id: string, minutes: number): Promise<void> {
        this.record(`ttl ${minutes}`, id);
    }

    async setAutoDeleteInterval(id: string, minutes: number): Promise<void> {
        this.record(`autodelete ${minutes}`, id);
    }

    async setAutoArchiveInterval(id: string, minutes: number): Promise<void> {
        this.record(`autoarchive ${minutes}`, id);
    }

    private record(operation: string, id: string): void {
        if (this.lifecycleFailure && operation.startsWith(this.lifecycleFailure)) {
            throw new Error(`${operation} failed`);
        }
        this.lifecycle.push(`${operation} ${id}`);
    }
}

export class FakeSandbox implements DaytonaSandbox {
    readonly id = 'sandbox-fixture';
    readonly started: Array<{ command: string; options: RemoteCommandOptions }> = [];
    readonly runs: Array<{ command: string; options: RemoteRunOptions }> = [];
    readonly previews: Array<{ port: number; ttlSeconds: number }> = [];
    readonly uploads = new Map<string, Uint8Array>();
    readonly missingCommands = new Set<string>();
    readonly ownedDirectories = new Set<string>();
    rootUnavailable = false;
    /** What the next preview URL requests answer, in order, before the default. */
    previewAnswers: Array<Error | string> = [];
    artifactDownload: Uint8Array | undefined;
    /** The archive a native state capture downloads. */
    nativeStateDownload: Uint8Array | undefined;
    workspaceDownload: Uint8Array | undefined;
    commandOutput = 'streamed output';
    diffOutput = '';
    installResult: { code: number; stdout: string; stderr: string } | undefined;
    nextRun: { code: number; stdout: string; stderr: string } | undefined;
    sandboxInfo: DaytonaSandboxInfo = { cpuCount: 1, memoryMB: 1_024, diskGb: 3 };
    uploadFailure: Error | undefined;
    holdProcesses = false;
    killedProcesses = 0;
    /** The state Daytona reports when the sandbox is looked up. */
    state: string | undefined;
    /** Whether the runner's server already accepts connections. */
    listening = false;
    probes = 0;
    baselineFailure = false;
    input = '';
    /** Files a download reads, by sandbox path, before the collection defaults. */
    readonly files = new Map<string, Uint8Array>();
    /** Ports something listens on, beyond the runner's server. */
    readonly listeningPorts = new Set<number>();
    /** Commands followed over the log stream, with the output they report to. */
    readonly follows: Array<{
        command: string;
        output: LogOutput;
        stopped: boolean;
    }> = [];
    /** Every signed preview URL minted and expired, in order. */
    readonly signed: Array<{ port: number; ttlSeconds: number }> = [];
    readonly expired: Array<{ port: number; token: string }> = [];

    async run(command: string, options: RemoteRunOptions = {}) {
        this.runs.push({ command, options });
        if (command.includes('diff --cached --binary'))
            return result(0, this.diffOutput);
        if (this.nextRun && command.startsWith("'opencode'")) {
            const result = this.nextRun;
            this.nextRun = undefined;
            return result;
        }
        for (const tools of [new SandboxTools(true), new SandboxTools(false)]) {
            if (command === tools.probeCommand()) {
                const missing = tools.names.filter((name) =>
                    this.missingCommands.has(name)
                );
                return missing.length > 0
                    ? result(1, `${missing.join(' ')}\n`)
                    : result(0);
            }
            if (command === tools.installCommand()) {
                if (this.installResult) return this.installResult;
                for (const name of tools.names) this.missingCommands.delete(name);
                return result(0);
            }
        }
        if (command === identityCommand) return result(0, '1000:1000');
        if (options.user === 'root' && command.includes('mkdir -p')) {
            return this.rootUnavailable
                ? result(1, '', 'root access is required')
                : result(0);
        }
        if (command.includes('mkdir -p') && command.includes('chmod 700')) {
            const targets = [...command.matchAll(/mkdir -p '([^']+)'/g)].map(
                (match) => match[1] as string
            );
            // Nested targets have a writable parent; targets under / need pre-owning.
            return targets.every(
                (path) => posix.dirname(path) !== '/' || this.ownedDirectories.has(path)
            )
                ? result(0)
                : result(1, '', 'Permission denied');
        }
        const ownership = [...command.matchAll(/test -O '([^']+)'/g)].map(
            (match) => match[1] as string
        );
        if (ownership.length > 0) {
            return ownership.every((path) => this.ownedDirectories.has(path))
                ? result(0)
                : result(1);
        }
        if (command === 'tar --help 2>&1') return result(0, '--null');
        if (command.startsWith('command -v')) {
            const name = command.match(/'([^']+)'/)?.[1] ?? 'tool';
            if (this.missingCommands.has(name)) return result(1);
            return result(0, `/usr/bin/${name}\n`);
        }
        if (command.includes('/dev/tcp') || command.includes('curl -s')) {
            const port = Number(command.match(/\/dev\/tcp\/127\.0\.0\.1\/(\d+)/)?.[1]);
            if (this.listeningPorts.has(port)) return result(0);
            this.probes += 1;
            return this.listening ? result(0) : result(1);
        }
        if (command.includes('rev-list --max-parents=0')) {
            return this.baselineFailure ? result(1) : result(0, `${'a'.repeat(40)}\n`);
        }
        if (command.includes('rev-parse HEAD')) return result(0, `${'a'.repeat(40)}\n`);
        return result(0);
    }

    async fileSize(path: string): Promise<number> {
        return this.remoteBytes(path).byteLength;
    }

    async start(command: string, options: RemoteCommandOptions = {}) {
        this.started.push({ command, options });
        await options.onStdout?.(this.commandOutput);
        let release: (() => void) | undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const process: RemoteCommand = {
            wait: async () => {
                if (this.holdProcesses) await held;
                return this.holdProcesses ? result(143) : result(0);
            },
            sendStdin: async (value) => {
                this.input +=
                    typeof value === 'string' ? value : new TextDecoder().decode(value);
            },
            closeStdin: async () => {},
            kill: async () => {
                this.killedProcesses++;
                release?.();
            },
        };
        return process;
    }

    async upload(path: string, data: Uint8Array): Promise<void> {
        if (this.uploadFailure) throw this.uploadFailure;
        this.uploads.set(path, data);
    }

    async download(path: string): Promise<ReadableStream<Uint8Array>> {
        return new Blob([this.remoteBytes(path)]).stream();
    }

    /** What the sandbox would hold at a collection path: unchanged input, no deletions. */
    private remoteBytes(path: string): Uint8Array {
        if (path.includes('workbench-eval-finished')) {
            return this.workspaceDownload ?? new Uint8Array();
        }
        const file = this.files.get(path);
        if (file) return file;
        if (path.includes('workbench-native-state')) {
            return this.nativeStateDownload ?? new Uint8Array();
        }
        if (path.includes('workbench-artifacts')) {
            return this.artifactDownload ?? new Uint8Array();
        }
        const output = path.match(/workbench-output-(\d+)/)?.[1];
        if (output !== undefined) {
            return (
                this.uploads.get(`/tmp/workbench-input-${output}.tar.gz`) ??
                new Uint8Array()
            );
        }
        return new Uint8Array();
    }

    async previewUrl(port: number, ttlSeconds: number): Promise<string> {
        this.previews.push({ port, ttlSeconds });
        const answer = this.previewAnswers.shift();
        if (answer instanceof Error) throw answer;
        return answer ?? `https://${port}-token.proxy.daytona.test`;
    }

    async signedPreviewUrl(
        port: number,
        ttlSeconds: number
    ): Promise<DaytonaSignedPreviewUrl> {
        this.signed.push({ port, ttlSeconds });
        const token = `signed-token-${this.signed.length}`;
        return { url: `https://${port}-${token}.proxy.daytona.test`, token };
    }

    async expireSignedPreviewUrl(port: number, token: string): Promise<void> {
        this.expired.push({ port, token });
    }

    async follow(command: string, output: LogOutput) {
        const entry = { command, output, stopped: false };
        this.follows.push(entry);
        return {
            stop: async () => {
                entry.stopped = true;
            },
        };
    }

    async info(): Promise<DaytonaSandboxInfo> {
        return this.sandboxInfo;
    }
}

export function result(code: number, stdout = '', stderr = '') {
    return { code, stdout, stderr };
}

export async function fixture(
    overrides: {
        runtimes?: Record<string, WorkbenchRuntimeConfig>;
        requirements?: WorkbenchRequirements;
    } = {}
): Promise<ResolvedWorkbench> {
    const repository = track(
        await mkdtemp(join(tmpdir(), 'workbench-daytona-runtime-'))
    );
    const packageDirectory = join(repository, '.workbenches', 'daytona-fixture');
    await mkdir(packageDirectory, { recursive: true });
    const manifestPath = join(packageDirectory, 'workbench.yml');
    const instructionsPath = join(packageDirectory, 'instructions.md');
    await writeFile(manifestPath, 'fixture');
    await writeFile(instructionsPath, 'Use the fixture.');
    await writeFile(join(repository, 'source.txt'), 'baseline');
    return {
        manifestPath,
        packageDirectory,
        repositoryDirectory: repository,
        instructionsPath,
        skills: [],
        manifest: {
            spec: 1,
            version: '0.1.0',
            name: 'daytona-fixture',
            runner: 'opencode',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtimes: overrides.runtimes ?? {
                daytona: { class: 'linux', image: 'ghcr.io/example/workbench:1.0.0' },
            },
            ...(overrides.requirements ? { requirements: overrides.requirements } : {}),
        },
    };
}

export function request(workbench: ResolvedWorkbench) {
    return {
        workbench,
        workspaceDirectory: workbench.repositoryDirectory,
        environment: { OPENAI_API_KEY: 'fixture-key' },
        runner: RunnerRegistry.standard()
            .resolve(workbench.manifest.runner)
            .runtimeContract(),
        assets: [
            { path: workbench.repositoryDirectory, access: 'read-write' as const },
            { path: workbench.packageDirectory, access: 'read-only' as const },
        ],
    };
}
