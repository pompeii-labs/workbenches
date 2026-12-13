import { join } from 'node:path';
import { RepositoryCredentials } from '../../repositories/credentials.js';
import { RepositoryGit } from '../../repositories/git.js';
import { WorkbenchError } from '../core/error.js';
import type { EvalV2Commit, EvalV2Commits } from '../core/v2/starting.js';
import { EvalV2Blobs } from './blobs.js';
import { EvalV2GitAccess } from './gitaccess.js';
import type { EvalV2Staging } from './staging.js';

export interface EvalV2RepositorySource {
    locate(
        repository: string,
        commit: string
    ): Promise<{ url: string; commit: string }>;
}

/** Resolves GitHub commit names with the host's access, never the agent's. */
export class EvalV2GitHubSource implements EvalV2RepositorySource {
    constructor(private readonly environment: Record<string, string | undefined>) {}

    async locate(repository: string, commit: string) {
        const token = await new EvalV2GitAccess(this.environment).token();
        const response = await fetch(
            `https://api.github.com/repos/${repository}/commits/${commit}`,
            {
                headers: {
                    Accept: 'application/vnd.github+json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                signal: AbortSignal.timeout(120000),
            }
        );
        if (!response.ok) throw new Error('Repository or commit unavailable');
        const value: unknown = await response.json();
        if (
            typeof value !== 'object' ||
            !value ||
            !('sha' in value) ||
            typeof value.sha !== 'string' ||
            !/^[a-f0-9]{40}$/.test(value.sha)
        )
            throw new Error('Invalid commit identity');
        return { url: `https://github.com/${repository}.git`, commit: value.sha };
    }
}

/** Reads a shallow bare object store, never a filtered checkout or archive. */
export class EvalV2Repository implements EvalV2Commits {
    private readonly requests = new Map<string, Promise<EvalV2Commit>>();
    private readonly objects = new Map<string, Promise<EvalV2Commit>>();

    constructor(
        private readonly staging: EvalV2Staging,
        private readonly environment: Record<string, string | undefined>,
        private readonly source: EvalV2RepositorySource = new EvalV2GitHubSource(
            environment
        )
    ) {}

    resolve(repository: string, commit: string): Promise<EvalV2Commit> {
        const key = `${repository}@${commit}`;
        let pending = this.requests.get(key);
        if (!pending) {
            pending = this.resolveOnce(repository, commit);
            this.requests.set(key, pending);
        }
        return pending;
    }

    private async resolveOnce(
        repository: string,
        commit: string
    ): Promise<EvalV2Commit> {
        try {
            const target = await this.source.locate(repository, commit);
            if (
                !/^[a-f0-9]{40}$/.test(target.commit) ||
                !target.commit.startsWith(commit)
            )
                throw new Error('Unknown or ambiguous commit');
            const key = `${repository}@${target.commit}`;
            let pending = this.objects.get(key);
            if (!pending) {
                pending = this.read(repository, target.url, target.commit);
                this.objects.set(key, pending);
            }
            return await pending;
        } catch (error) {
            if (error instanceof WorkbenchError) throw error;
            throw new WorkbenchError(
                'EVAL_REPOSITORY_UNAVAILABLE',
                `Cannot resolve ${repository} commit ${commit}; check repository access and the unambiguous commit id`
            );
        }
    }

    private async read(
        repository: string,
        url: string,
        commit: string
    ): Promise<EvalV2Commit> {
        const directory = await this.staging.directory();
        await this.git(directory, ['init', '--bare', '--quiet', '--template=']);
        const fetchArgs = [
            'fetch',
            '--quiet',
            '--depth=1',
            '--no-tags',
            '--no-recurse-submodules',
            url,
            commit,
        ];
        if (url.startsWith('https://github.com/'))
            await new RepositoryGit(this.environment).execute(
                directory,
                fetchArgs,
                await new EvalV2GitAccess(this.environment).token()
            );
        else await this.git(directory, fetchArgs);
        const identity = this.text(
            await this.git(directory, ['rev-parse', 'FETCH_HEAD^{commit}'])
        ).trim();
        if (identity !== commit) throw new Error('Commit identity changed');
        const listing = this.text(
            await this.git(directory, ['ls-tree', '-r', '-z', '-l', commit])
        );
        const files = new Map<
            string,
            { bytes: Uint8Array; mode: number; link?: string }
        >();
        const entries: { path: string; mode: string; object: string; size: number }[] =
            [];
        let size = 0;
        for (const record of listing.split('\0').filter(Boolean)) {
            const match = /^([0-9]+) (\w+) ([a-f0-9]+)\s+([0-9-]+)\t([\s\S]+)$/.exec(
                record
            );
            if (!match) throw new Error('Invalid git tree');
            const [, mode, kind, object, bytes, path] = match;
            if (!path || !mode || !object) throw new Error('Invalid git entry');
            if (kind !== 'blob' || mode === '160000')
                this.unsafe(path, 'Submodules are not supported');
            this.path(path);
            const length = Number(bytes);
            size += length;
            entries.push({ path, mode, object, size: length });
        }
        if (size > 500 * 1024 * 1024)
            throw new WorkbenchError(
                'EVAL_REPOSITORY_TOO_LARGE',
                `${repository} has ${size} bytes of files; the limit is 500 MiB`
            );
        let index = 0;
        for await (const bytes of new EvalV2Blobs(this.environment).read(
            directory,
            entries
        )) {
            const entry = entries[index++];
            if (!entry) throw new Error('Unexpected Git blob');
            if (bytes.length !== entry.size) throw new Error('Git object size changed');
            if (
                /^version https:\/\/git-lfs.github.com\/spec\/v1(?:\r?\n|$)/.test(
                    this.text(bytes.subarray(0, 128))
                )
            )
                this.unsafe(entry.path, 'Git LFS pointers are not supported');
            if (entry.mode === '120000') {
                const link = this.text(bytes);
                this.link(entry.path, link);
                files.set(entry.path, { bytes, mode: 0o777, link });
            } else
                files.set(entry.path, {
                    bytes,
                    mode: entry.mode === '100755' ? 0o755 : 0o644,
                });
        }
        // Follow link chains too, so a contained link cannot escape through another link.
        for (const [path, file] of files) {
            if (file.link === undefined) continue;
            const pending = path.split('/');
            const resolved: string[] = [];
            let followed = 0;
            while (pending.length) {
                const part = pending.shift();
                if (!part || part === '.') continue;
                if (part === '..') {
                    if (!resolved.length)
                        this.unsafe(path, 'Symlink leaves the repository');
                    resolved.pop();
                    continue;
                }
                resolved.push(part);
                const target = resolved.join('/');
                const link = files.get(target)?.link;
                if (link === undefined) continue;
                // Cycles remain links, but cannot be traversed past the filesystem's link limit.
                if (++followed > 40) break;
                resolved.pop();
                pending.unshift(...link.split('/'));
            }
        }
        return { repository, commit, files, directories: new Map() };
    }

    private path(path: string): void {
        if (
            path.startsWith('/') ||
            path.includes('\\') ||
            /^[a-z]:/i.test(path) ||
            path.split('/').some((part) => part === '..' || part === '.git')
        )
            this.unsafe(path, 'Unsafe repository path');
    }

    private link(path: string, link: string): void {
        if (
            !link ||
            link.includes('\0') ||
            link.startsWith('/') ||
            link.includes('\\') ||
            /^[a-z]:/i.test(link)
        )
            this.unsafe(path, 'Symlink leaves the repository');
        const target = join(path, '..', link);
        if (target === '..' || target.startsWith('../'))
            this.unsafe(path, 'Symlink leaves the repository');
    }

    private unsafe(path: string, reason: string): never {
        throw new WorkbenchError('EVAL_REPOSITORY_UNSAFE', `${reason}: ${path}`);
    }

    private text(bytes: Uint8Array): string {
        return new TextDecoder().decode(bytes);
    }

    private async git(directory: string, args: string[]): Promise<Uint8Array> {
        const child = Bun.spawn(
            [
                'git',
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'core.fsmonitor=false',
                ...args,
            ],
            {
                cwd: directory,
                env: {
                    ...new RepositoryCredentials(this.environment).controlEnvironment(),
                    GIT_TERMINAL_PROMPT: '0',
                    GIT_ASKPASS: '/bin/false',
                    SSH_ASKPASS: '/bin/false',
                },
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'ignore',
            }
        );
        const timeout = setTimeout(() => child.kill(), 120000);
        try {
            const bytes = new Uint8Array(
                await new Response(child.stdout).arrayBuffer()
            );
            if ((await child.exited) !== 0) throw new Error('Git operation failed');
            return bytes;
        } finally {
            clearTimeout(timeout);
        }
    }
}
