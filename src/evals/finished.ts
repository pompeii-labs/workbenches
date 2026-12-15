import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import { WorkspaceLinks } from '../runtimes/staging/links.js';
import { TransferRules } from '../runtimes/staging/rules.js';
import type { TarEntry } from '../runtimes/staging/tar.js';
import { WorkbenchError } from './core/error.js';
import { EvalFolder } from './folder.js';

/** Owns the host copy handed from the stopped agent to a fresh grading workspace. */
export class EvalFinishedWorkspace {
    /** What the copy goes on without: links that pointed outside the workspace, and the installed packages they were in. */
    readonly omitted: string[] = [];
    private directory: string | undefined;

    constructor(private readonly temporaryDirectory = tmpdir()) {}

    async capture(runtime: Pick<PreparedRuntime, 'captureWorkspace'>): Promise<string> {
        if (!runtime.captureWorkspace)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Runtime cannot hand off finished workspace files'
            );
        this.directory = await mkdtemp(
            join(this.temporaryDirectory, 'workbench-eval-finished-')
        );
        const rules = new TransferRules('Eval');
        try {
            const entries = await runtime.captureWorkspace(this.directory, (path) =>
                this.omitted.push(path)
            );
            const incomplete = this.incomplete(rules);
            for (const path of incomplete)
                await rm(join(this.directory, path), { recursive: true, force: true });
            const links: TarEntry[] = [];
            for (const entry of entries ?? []) {
                rules.validateRelativePath(entry.name);
                if (entry.name.split('/').includes('.git')) continue;
                if (incomplete.some((path) => within(entry.name, path))) continue;
                const path = join(this.directory, entry.name);
                if (entry.type === 'symlink') {
                    if (entry.link === undefined)
                        throw new Error(`Missing workspace link target: ${entry.name}`);
                    rules.validateSymlink({
                        parent: dirname(path),
                        link: entry.link,
                        displayPath: entry.name,
                        root: this.directory,
                    });
                    links.push(entry);
                    continue;
                }
                await mkdir(dirname(path), { recursive: true });
                if (entry.type === 'directory') await mkdir(path, { recursive: true });
                else {
                    await writeFile(path, entry.content, {
                        flag: 'wx',
                        mode: entry.mode & 0o777,
                    });
                    await chmod(path, entry.mode & 0o777);
                }
            }
            // Files are written before links so an archive cannot write through a linked parent.
            for (const entry of links) {
                const path = join(this.directory, entry.name);
                let parent = this.directory;
                for (const part of entry.name.split('/').slice(0, -1)) {
                    parent = join(parent, part);
                    const details = await lstat(parent).catch(() => undefined);
                    if (details && (!details.isDirectory() || details.isSymbolicLink()))
                        throw new Error(`Unsafe workspace link parent: ${entry.name}`);
                }
                await mkdir(dirname(path), { recursive: true });
                await symlink(entry.link ?? '', path);
            }
            return this.directory;
        } catch (error) {
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                `Finished workspace hand-off failed: ${error instanceof Error ? error.message : 'workspace files could not be transferred'}`
            );
        }
    }

    async cleanup(): Promise<void> {
        await new EvalFolder(this.directory).remove();
    }

    /**
     * Installed packages that lost a link, which grading must not get half of:
     * the check's own setup installs them again. Each one replaces its links in `omitted`.
     */
    private incomplete(rules: TransferRules): string[] {
        const paths = [
            ...new Set(
                this.omitted.flatMap((path) => WorkspaceLinks.installation(path) ?? [])
            ),
        ];
        for (const path of paths) rules.validateRelativePath(path);
        const kept = this.omitted.filter(
            (omitted) => !paths.some((path) => within(omitted, path))
        );
        this.omitted.splice(0, this.omitted.length, ...kept, ...paths);
        return paths;
    }
}

function within(path: string, parent: string): boolean {
    return path === parent || path.startsWith(`${parent}/`);
}
