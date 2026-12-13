import { RepositoryCredentials } from '../../repositories/credentials.js';
import { RepositoryGit } from '../../repositories/git.js';
import { WorkbenchError } from '../core/error.js';
import type { EvalV2Commit, EvalV2Commits } from '../core/v2/starting.js';
import { EvalV2GitAccess } from './gitaccess.js';
import { EvalV2RepositoryTree } from './repositorytree.js';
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
        return {
            repository,
            commit,
            ...(await new EvalV2RepositoryTree(this.environment).read(
                directory,
                listing,
                repository
            )),
        };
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
