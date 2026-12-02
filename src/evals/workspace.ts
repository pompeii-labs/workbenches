import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { PortableWorkspace } from '../runtimes/staging/portable.js';
import { WorkbenchError } from './error.js';

export class EvalWorkspace {
    private directory: string | undefined;
    private commit: string | undefined;

    async create(fixture?: string, reference?: string): Promise<string> {
        this.directory = await mkdtemp(join(tmpdir(), 'workbench-eval-workspace-'));
        const path = join(this.directory, 'workspace');
        await mkdir(path);
        if (fixture) await this.copy(fixture, path);
        await this.git(path, ['init', '--quiet', '--template=']);
        await this.git(path, ['add', '--all', '--force']);
        await this.git(path, [
            'commit',
            '--quiet',
            '--allow-empty',
            '-m',
            'Eval starting workspace',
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
        if (this.directory) await rm(this.directory, { recursive: true, force: true });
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
        await cp(source, destination, {
            recursive: true,
            filter: async (path) => {
                const parts = relative(source, path).split(/[\\/]/);
                if (parts.includes('.git')) return false;
                const details = await lstat(path);
                if (!details.isDirectory() && !details.isFile())
                    throw new WorkbenchError(
                        'EVAL_FIXTURE_UNSAFE',
                        'Eval workspaces must contain only portable regular files and directories'
                    );
                return true;
            },
        });
    }

    private async git(cwd: string, args: string[]): Promise<string> {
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
                    '-c',
                    'user.name=Workbench',
                    '-c',
                    'user.email=eval@workbench.invalid',
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'commit.gpgSign=false',
                    ...args,
                ],
                { cwd }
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
