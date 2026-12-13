import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { YAML } from 'bun';
import { WorkbenchPackage } from '../../catalog/package.js';
import { RunnerRegistry } from '../../runners/registry.js';
import { WorkspaceProtection } from '../../runtimes/staging/protection.js';
import type { ResolvedWorkbench } from '../../types.js';
import { WorkbenchManifestParser } from '../../workbench/manifest.js';
import { PackagePartition } from '../../workbench/packagepartition.js';
import { Workbench } from '../../workbench/workbench.js';
import { WorkbenchError } from '../core/error.js';
import type { EvalV2Package } from '../core/v2/packages.js';
import { DiskEvalFiles } from '../files.js';

/** Owns every temporary package used by one plan, including partial failures. */
export class EvalV2Staging {
    private root: Promise<string> | undefined;
    private sequence = 0;

    constructor(private readonly runners = RunnerRegistry.standard()) {}

    async directory(): Promise<string> {
        this.root ??= mkdtemp(join(tmpdir(), 'workbench-eval-v2-'));
        const directory = join(await this.root, `files${this.sequence++}`);
        await mkdir(directory);
        return directory;
    }

    async freeze(workbench: ResolvedWorkbench): Promise<EvalV2Package> {
        const directories = await this.check(workbench.packageDirectory);
        const files = await new WorkbenchPackage(workbench).files();
        const manifest = files.find((file) => file.path === 'workbench.yml');
        if (!manifest)
            throw new WorkbenchError(
                'EVAL_SETUP_INVALID',
                'Frozen package has no workbench.yml'
            );
        return {
            manifest: new WorkbenchManifestParser().parse(
                YAML.parse(new TextDecoder().decode(manifest.bytes))
            ),
            files: new Map(files.map((file) => [file.path, file.bytes])),
            executable: new Set(
                files.filter((file) => file.executable).map((file) => file.path)
            ),
            directories,
        };
    }

    async materialize(source: EvalV2Package): Promise<ResolvedWorkbench> {
        this.root ??= mkdtemp(join(tmpdir(), 'workbench-eval-v2-'));
        const directory = join(
            await this.root,
            '.workbenches',
            `setup-${this.sequence++}`
        );
        const safe = (path: string) => {
            if (
                path.startsWith('/') ||
                path.includes('\\') ||
                /^[a-z]:/i.test(path) ||
                path
                    .split('/')
                    .some((part) => part === '..' || part === '.' || !part) ||
                new WorkspaceProtection().protectedWorkspacePath(path)
            )
                throw new WorkbenchError(
                    'EVAL_PACKAGE_UNSAFE',
                    `Unsafe package path: ${path}`
                );
        };
        for (const path of source.directories ?? []) {
            safe(path);
            await mkdir(join(directory, path), { recursive: true });
        }
        for (const [path, bytes] of source.files) {
            safe(path);
            const target = join(directory, path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, bytes, {
                mode: source.executable.has(path) ? 0o755 : 0o644,
            });
        }
        return Workbench.load(directory, this.runners);
    }

    /** Removal can briefly fail with ENOTEMPTY after containers used these folders, so it retries. */
    async cleanup(): Promise<void> {
        if (!this.root) return;
        const directory = await this.root;
        for (let attempt = 1; ; attempt++) {
            try {
                await rm(directory, { recursive: true, force: true });
                return;
            } catch (error) {
                if (attempt === 5)
                    throw new WorkbenchError(
                        'EVAL_CLEANUP_FAILED',
                        `Could not remove ${directory}: ${error instanceof Error ? error.message : String(error)}`
                    );
                await setTimeout(attempt * 200);
            }
        }
    }

    static async digest(source: EvalV2Package): Promise<string> {
        return WorkbenchPackage.digest(
            [...source.files].map(([path, bytes]) => ({
                path,
                bytes,
                executable: source.executable.has(path),
            }))
        );
    }

    private async check(directory: string, relative = ''): Promise<Set<string>> {
        const directories = new Set<string>();
        const files = new DiskEvalFiles();
        for (const name of await files.list(directory)) {
            const path = join(directory, name);
            const packagePath = relative ? `${relative}/${name}` : name;
            if (
                !PackagePartition.isEval(packagePath) &&
                new WorkspaceProtection().protectedWorkspacePath(packagePath)
            )
                throw new WorkbenchError(
                    'EVAL_PACKAGE_UNSAFE',
                    'Protected files cannot enter an eval snapshot'
                );
            const entry = await files.stat(path);
            if (entry?.kind === 'directory') {
                directories.add(packagePath);
                for (const child of await this.check(path, packagePath))
                    directories.add(child);
            } else if (entry?.kind !== 'file')
                throw new WorkbenchError(
                    'EVAL_PACKAGE_UNSAFE',
                    'Eval packages must contain regular files and directories'
                );
        }
        return directories;
    }
}
