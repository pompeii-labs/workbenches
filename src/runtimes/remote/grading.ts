import { WorkbenchError } from '../../evals/core/error.js';
import type { EvalBundle } from '../../evals/core/files.js';
import type { RuntimePrepareRequest, RuntimeStagedFiles } from '../contracts.js';
import { quote } from '../staging/shell.js';
import type { AssetSource } from '../staging/source.js';
import { TarArchive, type TarEntry } from '../staging/tar.js';
import type { RemoteTransfer, StagedAsset } from '../staging/transfer.js';
import type { RemoteSandbox } from './runtime.js';

export interface RemoteGradingInput {
    workspace: TarEntry[];
    /** The attempt's original Git directory in the provider's asset source. */
    baselineDirectory: string;
}

/** Owns the finished workspace handed to a fresh, check-only runtime. */
export class RemoteGrading {
    readonly request: RuntimePrepareRequest;
    private readonly entries: TarEntry[];

    constructor(
        request: RuntimePrepareRequest,
        readonly input: RemoteGradingInput,
        maximumBytes: number
    ) {
        this.entries = RemoteGrading.workspace(input.workspace, maximumBytes);
        const roots = [
            request.workspaceDirectory,
            request.workbench.packageDirectory,
            input.baselineDirectory,
        ];
        for (const root of roots) {
            if (!root.startsWith('/') || root.endsWith('/'))
                throw new Error('Grading assets require absolute directory paths');
            validatePath(root.slice(1));
        }
        if (new Set(roots).size !== roots.length)
            throw new Error('Grading assets must be separate directories');
        this.request = {
            workbench: {
                ...request.workbench,
                manifest: {
                    ...request.workbench.manifest,
                    env: Object.fromEntries(
                        Object.keys(request.workbench.manifest.env).map((name) => [
                            name,
                            { required: false },
                        ])
                    ),
                },
            },
            workspaceDirectory: request.workspaceDirectory,
            environment: request.environment,
            purpose: 'build',
            ...(request.signal ? { signal: request.signal } : {}),
            assets: [
                { path: request.workspaceDirectory, access: 'read-write' },
                { path: request.workbench.packageDirectory, access: 'read-only' },
                { path: input.baselineDirectory, access: 'read-only' },
            ],
        };
    }

    /** Validates all entries before any archive can write through a linked parent. */
    static workspace(entries: TarEntry[], maximumBytes: number): TarEntry[] {
        const accepted: TarEntry[] = [];
        const kinds = new Map<string, TarEntry['type']>();
        let bytes = 0;
        for (const entry of entries) {
            validatePath(entry.name);
            if (entry.name.split('/').includes('.git')) continue;
            if (!['file', 'directory', 'symlink'].includes(entry.type))
                throw new Error(`Unsupported workspace hand-off file: ${entry.name}`);
            if (kinds.has(entry.name))
                throw new Error(`Duplicate workspace hand-off path: ${entry.name}`);
            kinds.set(entry.name, entry.type);
            if (entry.type === 'symlink') {
                const link = entry.link;
                if (!link || link.includes('\0'))
                    throw new Error(`Unsafe workspace symlink: ${entry.name}`);
                if (RemoteGrading.leaves(entry.name, link))
                    throw new Error(`Escaping workspace symlink: ${entry.name}`);
            }
            bytes += entry.content.byteLength;
            if (bytes > maximumBytes)
                throw new Error('Finished workspace exceeds the transfer safety limit');
            accepted.push({
                ...entry,
                mode: entry.mode & 0o777,
                content: entry.content.slice(),
            });
        }
        for (const entry of accepted) {
            const parts = entry.name.split('/');
            for (let depth = 1; depth < parts.length; depth++) {
                const kind = kinds.get(parts.slice(0, depth).join('/'));
                if (kind && kind !== 'directory')
                    throw new Error(`Unsafe workspace hand-off parent: ${entry.name}`);
            }
        }
        return accepted;
    }

    /** Whether a link is absolute or climbs out of the workspace. */
    private static leaves(path: string, link: string): boolean {
        if (link.startsWith('/')) return true;
        const parts = path.split('/').slice(0, -1);
        for (const part of link.split('/')) {
            if (part === '..') {
                if (!parts.pop()) return true;
            } else if (part !== '.' && part !== '') parts.push(part);
        }
        return false;
    }

    static async capture(
        sandbox: RemoteSandbox,
        workspaceDirectory: string,
        maximumBytes: number,
        onOmitted?: (path: string) => void
    ): Promise<TarEntry[]> {
        const archive = `/tmp/workbench-eval-finished-${crypto.randomUUID()}.tar.gz`;
        try {
            const result = await sandbox.run(
                [
                    `cd ${quote(workspaceDirectory)}`,
                    'unsupported=$(find . -name .git -prune -o ! -type f ! -type d ! -type l -print -quit)',
                    'test -z "$unsupported"',
                    `tar --exclude=.git -czf ${quote(archive)} .`,
                ].join(' && ')
            );
            if (result.code !== 0)
                throw new Error(
                    'Finished workspace contains unsupported files or could not be captured'
                );
            if ((await sandbox.fileSize(archive)) > maximumBytes)
                throw new Error('Finished workspace exceeds the transfer safety limit');
            const reader = (await sandbox.download(archive)).getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
                while (true) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    size += chunk.value.byteLength;
                    if (size > maximumBytes)
                        throw new Error(
                            'Finished workspace exceeds the transfer safety limit'
                        );
                    chunks.push(chunk.value);
                }
            } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
            }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            const tar = await TarArchive.gunzip(bytes, {
                maximumBytes: maximumBytes + 64 * 1024 * 1024,
            });
            const entries = tar.entries({ maximumBytes }).flatMap((entry) => {
                const name = entry.name.replace(/^\.\//, '').replace(/\/$/, '');
                if (!name || name === '.') return [];
                if (entry.link && RemoteGrading.leaves(name, entry.link)) {
                    if (!name.split('/').includes('.git')) onOmitted?.(name);
                    return [];
                }
                return [{ ...entry, name }];
            });
            return RemoteGrading.workspace(entries, maximumBytes);
        } finally {
            await RemoteGrading.releaseArchive(sandbox, archive);
        }
    }

    private static async releaseArchive(sandbox: RemoteSandbox, path: string) {
        if ((await sandbox.run(`rm -f ${quote(path)}`)).code !== 0)
            throw new Error('Could not release finished workspace archive');
    }

    source(source: AssetSource): AssetSource {
        const stat: AssetSource['stat'] = async (path) =>
            path === this.request.workspaceDirectory
                ? { kind: 'directory', size: 0, mode: 0o755 }
                : source.stat(path);
        return {
            stat,
            lstat: (path) => source.lstat(path),
            list: (path) => source.list(path),
            readLink: (path) => source.readLink(path),
            read: (path) => source.read(path),
        };
    }

    transfer(transfer: RemoteTransfer): RemoteTransfer {
        return {
            pack: async (binding, maximumBytes, options): Promise<StagedAsset> => {
                if (binding.hostPath !== this.request.workspaceDirectory)
                    return transfer.pack(binding, maximumBytes, options);
                const bytes = this.entries.reduce(
                    (total, entry) => total + entry.content.byteLength,
                    0
                );
                const archive = await TarArchive.pack(this.entries).gzip();
                if (bytes > maximumBytes)
                    throw new Error(
                        'Finished workspace exceeds the transfer safety limit'
                    );
                return {
                    binding,
                    sourceIsDirectory: true,
                    bytes,
                    excludedPaths: [],
                    syncExcludedPaths: [],
                    archiveBytes: async () => archive,
                    cleanup: async () => {},
                };
            },
            collector: () => {
                throw new Error('Grading runtimes do not collect attempt outcomes');
            },
            // Check-only sandboxes carry no runner state to persist.
            captureNativeState: async () => {},
        };
    }
}

export interface GradingSandbox extends Pick<RemoteSandbox, 'run'> {
    upload(path: string, bytes: Uint8Array): Promise<void>;
}

/** Owns in-memory grading bundle leases inside a prepared sandbox. */
export class RemoteGradingFiles {
    private readonly leases = new Set<RuntimeStagedFiles>();

    constructor(
        private readonly sandbox: GradingSandbox,
        private readonly workspaceDirectory: string,
        private readonly maximumBytes: number
    ) {}

    async stage(bundle: EvalBundle): Promise<RuntimeStagedFiles> {
        const entries: TarEntry[] = [];
        let bytes = 0;
        for (const [name, file] of bundle) {
            validatePath(name);
            bytes += file.bytes.byteLength;
            if (bytes > this.maximumBytes)
                throw new Error('Check bundle exceeds the transfer safety limit');
            entries.push({
                name,
                type: file.directory ? 'directory' : 'file',
                content: file.bytes,
                mode: file.mode & 0o777,
            });
        }
        // A fresh engine-owned name never overlaps a path supplied by a check.
        const directory = `${this.workspaceDirectory}/.git/workbench-eval-bundle-${crypto.randomUUID()}`;
        const archive = `/tmp/workbench-eval-bundle-${crypto.randomUUID()}.tar.gz`;
        let released = false;
        const lease: RuntimeStagedFiles = {
            directory,
            cleanup: async () => {
                if (released) return;
                await this.run(
                    `if test -d ${quote(directory)} && test ! -L ${quote(directory)}; then chmod -R u+rwX ${quote(directory)}; fi && rm -rf ${quote(directory)} ${quote(archive)}`
                );
                released = true;
                this.leases.delete(lease);
            },
        };
        this.leases.add(lease);
        try {
            await this.sandbox.upload(archive, await TarArchive.pack(entries).gzip());
            await this.run(
                [
                    `test -d ${quote(this.workspaceDirectory)} && test ! -L ${quote(this.workspaceDirectory)}`,
                    `test -d ${quote(`${this.workspaceDirectory}/.git`)} && test ! -L ${quote(`${this.workspaceDirectory}/.git`)}`,
                    `mkdir -m 700 ${quote(directory)}`,
                    `tar -xzf ${quote(archive)} -C ${quote(directory)}`,
                    `chmod -R a-w ${quote(directory)}`,
                    `rm -f ${quote(archive)}`,
                ].join(' && ')
            );
            return lease;
        } catch (error) {
            await lease.cleanup();
            throw error;
        }
    }

    async cleanup(): Promise<void> {
        for (const lease of this.leases) await lease.cleanup();
    }

    private async run(command: string): Promise<void> {
        if ((await this.sandbox.run(command)).code !== 0)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Runtime could not stage or release the check bundle'
            );
    }
}

function validatePath(path: string): void {
    if (
        path.includes('\0') ||
        path.split('/').some((part) => !part || part === '.' || part === '..')
    )
        throw new Error(`Unsafe grading archive path: ${path}`);
}
