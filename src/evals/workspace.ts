import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { RepositoryCredentials } from '../repositories/credentials.js';
import { PortableWorkspace } from '../runtimes/staging/portable.js';
import { WorkbenchError } from './core/error.js';
import { EvalWorkspace as CoreWorkspace } from './core/workspace.js';
import { DiskEvalFiles } from './files.js';
import { EvalFolder } from './folder.js';

export class EvalWorkspace {
    private directory: string | undefined;
    private commit: string | undefined;

    constructor(
        private readonly temporaryDirectory = tmpdir(),
        private readonly neutral = false
    ) {}

    async create(fixture?: string, reference?: string): Promise<string> {
        return this.initialize(async (path) => {
            if (fixture) await this.copy(fixture, path);
        }, reference);
    }

    /** Finished portable trees can become a fresh baseline without carrying agent history. */
    async createSnapshot(source: string, force = true): Promise<string> {
        return this.initialize(
            (path) => new PortableWorkspace().copy(source, path),
            undefined,
            force
        );
    }

    private async initialize(
        copy: (path: string) => Promise<unknown>,
        reference?: string,
        force = true
    ): Promise<string> {
        this.directory = await mkdtemp(
            join(
                this.temporaryDirectory,
                this.neutral ? 'workbench-workspace-' : 'workbench-eval-workspace-'
            )
        );
        const path = join(this.directory, 'workspace');
        await mkdir(path);
        await copy(path);
        await this.git(path, ['init', '--quiet', '--template=']);
        await this.git(path, ['add', '--all', ...(force ? ['--force'] : [])]);
        await this.git(path, [
            'commit',
            '--quiet',
            '--allow-empty',
            '-m',
            this.neutral ? 'Starting workspace' : 'Eval starting workspace',
        ]);
        this.commit = (await this.git(path, ['rev-parse', 'HEAD'])).trim();
        await cp(join(path, '.git'), this.baselineDirectory, { recursive: true });
        if (reference) {
            for (const name of await readdir(path))
                if (name !== '.git')
                    await rm(join(path, name), { recursive: true, force: true });
            await this.copy(reference, path);
        }
        return path;
    }

    async createFinished(
        fixture: string | undefined,
        finished: string
    ): Promise<string> {
        const path = await this.create(fixture);
        for (const name of await readdir(path))
            if (name !== '.git')
                await rm(join(path, name), { recursive: true, force: true });
        await new PortableWorkspace().copy(finished, path);
        return path;
    }

    async cleanup(): Promise<void> {
        await new EvalFolder(this.directory).remove();
    }

    get baseline(): string {
        if (!this.commit)
            throw new WorkbenchError(
                'EVAL_WORKSPACE_NOT_READY',
                'Create the starting workspace first'
            );
        return this.commit;
    }

    get baselineDirectory(): string {
        if (!this.directory)
            throw new WorkbenchError(
                'EVAL_WORKSPACE_NOT_READY',
                'Create the starting workspace first'
            );
        return join(this.directory, 'baseline');
    }

    private async copy(source: string, destination: string): Promise<void> {
        const workspace = await new CoreWorkspace(new DiskEvalFiles()).describe(source);
        for (const directory of workspace.directories.keys())
            await mkdir(join(destination, directory), { recursive: true });
        for (const [name, file] of workspace.files) {
            const path = join(destination, name);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, file.bytes, { mode: file.mode });
            await chmod(path, file.mode);
        }
        for (const [directory, mode] of [...workspace.directories].reverse())
            await chmod(join(destination, directory), mode);
        if (workspace.mode !== undefined) await chmod(destination, workspace.mode);
    }

    private async git(cwd: string, args: string[]): Promise<string> {
        const identity = this.neutral
            ? { name: 'Workbench', email: 'workbench@workbench.invalid' }
            : CoreWorkspace.identity;
        try {
            const result = await promisify(execFile)(
                'env',
                [
                    '-u',
                    'GIT_AUTHOR_NAME',
                    '-u',
                    'GIT_AUTHOR_EMAIL',
                    '-u',
                    'GIT_COMMITTER_NAME',
                    '-u',
                    'GIT_COMMITTER_EMAIL',
                    'git',
                    ...(this.neutral ? ['-c', 'core.logAllRefUpdates=false'] : []),
                    '-c',
                    `user.name=${identity.name}`,
                    '-c',
                    `user.email=${identity.email}`,
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'commit.gpgSign=false',
                    ...args,
                ],
                {
                    cwd,
                    env: {
                        ...new RepositoryCredentials(process.env).controlEnvironment(),
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_CONFIG_SYSTEM: '/dev/null',
                        GIT_CONFIG_NOSYSTEM: '1',
                    },
                }
            );
            return result.stdout;
        } catch {
            throw new WorkbenchError(
                'EVAL_WORKSPACE_FAILED',
                'Could not create the starting git commit with the engine baseline identity.'
            );
        }
    }
}
