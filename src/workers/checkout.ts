import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalV2Tree } from '../evals/core/v2/starting.js';
import { EvalV2RepositoryTree } from '../evals/v2/repositorytree.js';
import { ProcessTree } from '../processes/tree.js';

import { WorkerRejection } from './contracts.js';
import type { WorkerLog } from './log.js';
import type { RunWorkspace } from './protocol.js';
import { WorkerPartRedaction } from './redaction.js';

/** Who a commit made in the checkout is by, and the address that does not receive mail. */
const COMMIT_AUTHOR = {
    name: 'Workbenches',
    email: 'noreply@workbenches.dev',
};

/** The user the run's credential is presented as in the remote's address. */
const REMOTE_USER = 'workbenches';

/**
 * Every git command the worker runs runs through these overrides: no hooks,
 * no filesystem monitor, no pager, no background maintenance, and no
 * signature verification, so a repository cannot make the worker's git do
 * work, and no redirect, so a fetch stays on the address it was given.
 */
const HARDENING = [
    '-c',
    'http.followRedirects=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    '-c',
    'gc.auto=0',
    '-c',
    'log.showSignature=false',
    '-c',
    'gpg.program=/bin/false',
];

/** What git may read from the worker's environment: its isolation and nothing of the account's. */
const GIT_ENVIRONMENT = [
    'PATH',
    'HOME',
    'TMPDIR',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL',
    'GIT_TERMINAL_PROMPT',
    'GH_CONFIG_DIR',
];

const CLONE_TIMEOUT_MS = 10 * 60 * 1000;

const GITHUB_ORIGIN = 'https://github.com';

/**
 * Clones a repository run's code into its workspace directory the way a
 * cloud run's sandbox does: a shallow fetch of the ref through the run's own
 * credential, left on a new local branch with the bot identity when the run
 * may push. No credential of the account is used; the caller passes the
 * isolated environment the run itself gets. The clone runs outside the
 * run's sandbox, so it fetches only from GitHub or the API the worker
 * belongs to, never from this machine or a network it can reach.
 */
export class WorkerCheckout {
    readonly #origins: readonly string[];

    /** `api` is the URL of the API the worker belongs to, whose proxy serves private repositories. */
    constructor(
        api: string,
        private readonly log?: Pick<WorkerLog, 'write'>
    ) {
        this.#origins = [GITHUB_ORIGIN, new URL(api).origin];
    }

    /** The address git fetches from and pushes to, with the run's credential in it when there is one. */
    static remote(url: string, credential: string | null): string {
        const address = new URL(url);
        if (credential) {
            address.username = REMOTE_USER;
            address.password = credential;
        }
        return address.toString();
    }

    /** A read-only seed fetch whose objects and configuration never reach the session. */
    async snapshot(
        source: { url: string; ref: string; credential: string | null },
        directory: string,
        environment: Record<string, string | undefined>,
        signal?: AbortSignal
    ): Promise<EvalV2Tree> {
        const addresses = [source.url];
        try {
            const address = new URL(source.url);
            addresses.push(...address.searchParams.values());
            if (
                !this.#origins.includes(address.origin) ||
                address.username ||
                address.password ||
                source.ref.startsWith('-')
            )
                throw new Error('The repository address or ref is not allowed');
            const env = {
                ...this.#environment(environment),
                HOME: directory,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_TERMINAL_PROMPT: '0',
            };
            await this.#git(directory, env, ['init', '--quiet', '--template='], signal);
            await this.#git(
                directory,
                {
                    ...env,
                    ...(source.credential
                        ? {
                              GIT_CONFIG_COUNT: '1',
                              GIT_CONFIG_KEY_0: 'http.extraHeader',
                              GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${source.credential}`).toString('base64')}`,
                          }
                        : {}),
                },
                ['fetch', '--quiet', '--depth', '1', source.url, source.ref],
                signal
            );
            const listing = await this.#git(
                directory,
                env,
                ['ls-tree', '-r', '-z', '-l', 'FETCH_HEAD'],
                signal
            );
            return await new EvalV2RepositoryTree(env).read(
                directory,
                listing,
                'Repository',
                signal
            );
        } catch (error) {
            throw new WorkerRejection(
                `The repository could not be fetched: ${new WorkerPartRedaction(
                    addresses
                ).text(
                    WorkerCheckout.scrub(
                        error instanceof Error ? error.message : String(error),
                        source.credential,
                        source.credential ?? undefined
                    )
                )}`
            );
        } finally {
            await rm(join(directory, '.git'), { recursive: true, force: true });
        }
    }

    /** Clones into `directory` and returns the commit it is on. */
    async clone(
        workspace: RunWorkspace,
        directory: string,
        environment: Record<string, string | undefined>,
        signal?: AbortSignal
    ): Promise<string> {
        const { credential } = workspace;
        try {
            if (workspace.ref.startsWith('-') || workspace.branch?.startsWith('-'))
                throw new Error('The ref or branch is not valid');
            const origin = new URL(workspace.url).origin;
            if (!this.#origins.includes(origin))
                throw new Error(`${origin} is neither GitHub nor this worker's API`);
            const env = this.#environment(environment);
            const git = (args: string[]) => this.#git(directory, env, args, signal);
            await rm(join(directory, '.git'), { recursive: true, force: true });
            await git(['init', '--quiet']);
            await git([
                'remote',
                'add',
                'origin',
                WorkerCheckout.remote(workspace.url, credential),
            ]);
            let fetched = false;
            if (workspace.clone) {
                try {
                    await this.#git(
                        directory,
                        {
                            ...env,
                            GIT_CONFIG_COUNT: '1',
                            GIT_CONFIG_KEY_0: 'http.extraHeader',
                            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${workspace.clone.credential}`).toString('base64')}`,
                        },
                        [
                            'fetch',
                            '--quiet',
                            '--depth',
                            '1',
                            workspace.clone.url,
                            workspace.ref,
                        ],
                        signal
                    );
                    fetched = true;
                } catch {
                    // The run's proxy remains usable if the short-lived credential is not.
                }
                this.log?.write(
                    `repository fetch: ${fetched ? 'direct' : 'proxy fallback'}`
                );
            }
            if (!fetched)
                await git([
                    'fetch',
                    '--quiet',
                    '--depth',
                    '1',
                    'origin',
                    workspace.ref,
                ]);
            await git(['checkout', '--quiet', '--force', 'FETCH_HEAD']);
            if (workspace.branch) {
                await git(['checkout', '--quiet', '-B', workspace.branch]);
                await git(['config', 'user.name', COMMIT_AUTHOR.name]);
                await git(['config', 'user.email', COMMIT_AUTHOR.email]);
                await git(['config', 'push.autoSetupRemote', 'true']);
            }
            return (await git(['rev-parse', 'HEAD'])).trim();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new WorkerRejection(
                `The repository could not be fetched: ${WorkerCheckout.scrub(reason, credential, workspace.clone?.credential)}`
            );
        }
    }

    /** The text with the credential, and the userinfo of any address in it, removed. */
    static scrub(
        text: string,
        credential: string | null,
        cloneCredential?: string
    ): string {
        let scrubbed = text;
        const forms = new Set<string>();
        for (const secret of [credential, cloneCredential]) {
            if (!secret) continue;
            forms.add(secret);
            forms.add(encodeURIComponent(secret));
        }
        if (cloneCredential)
            forms.add(
                Buffer.from(`x-access-token:${cloneCredential}`).toString('base64')
            );
        for (const form of forms) scrubbed = scrubbed.replaceAll(form, '[redacted]');
        return scrubbed.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1');
    }

    #environment(
        environment: Record<string, string | undefined>
    ): Record<string, string> {
        const env: Record<string, string> = {};
        for (const name of GIT_ENVIRONMENT) {
            const value = environment[name];
            if (value !== undefined) env[name] = value;
        }
        return env;
    }

    async #git(
        directory: string,
        env: Record<string, string>,
        args: string[],
        signal?: AbortSignal
    ): Promise<string> {
        signal?.throwIfAborted();
        const child = Bun.spawn(['git', ...HARDENING, ...args], {
            cwd: directory,
            env,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const stop = () => new ProcessTree().stop(child.pid);
        signal?.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(stop, CLONE_TIMEOUT_MS);
        try {
            const [code, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            if (code !== 0)
                throw new Error(
                    stderr.trim() || `git ${args[0]} exited with code ${code}`
                );
            return stdout;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
        }
    }
}
