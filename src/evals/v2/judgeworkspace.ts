import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PortableWorkspace } from '../../runtimes/staging/portable.js';
import type { EvalWorkspace } from '../workspace.js';

/** Owns the baseline and intent-to-add index used by every blind judge. */
export class EvalV2JudgeWorkspace {
    constructor(private readonly workspace: EvalWorkspace) {}

    async create(seed: string, finished: string): Promise<string> {
        const work = await this.workspace.createSnapshot(seed, true);
        for (const name of await readdir(work))
            if (name !== '.git')
                await rm(join(work, name), { recursive: true, force: true });
        await new PortableWorkspace().copy(finished, work);
        const options = {
            cwd: work,
            env: {
                PATH: process.env.PATH,
                HOME: work,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_SYSTEM: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
            },
            stdout: 'pipe' as const,
            stderr: 'ignore' as const,
        };
        const listing = Bun.spawn(
            ['git', 'ls-files', '--others', '--exclude-standard', '-z'],
            options
        );
        const paths = new Uint8Array(await new Response(listing.stdout).arrayBuffer());
        if (await listing.exited)
            throw new Error('Cannot list finished files for judge diff.');
        if (paths.length) {
            const add = Bun.spawn(
                [
                    'git',
                    '--literal-pathspecs',
                    'add',
                    '--intent-to-add',
                    '--pathspec-from-file=-',
                    '--pathspec-file-nul',
                ],
                { ...options, stdin: paths }
            );
            if (await add.exited)
                throw new Error('Cannot expose new finished files in judge diff.');
        }
        return work;
    }
}
