import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RepositoryCredentials } from '../../repositories/credentials.js';
import type { EvalFiles } from '../core/files.js';
import type { EvalV2Case, EvalV2Step } from '../core/v2/contracts.js';
import { EvalV2Grade } from '../core/v2/grading.js';
import type { EvalV2JudgeGrade } from '../core/v2/judge.js';
import type { EvalV2FileSet, EvalV2ProofHost } from '../core/v2/proof.js';
import type { EvalV2ScriptGrade } from '../core/v2/scripts.js';
import type { EvalV2Starting, EvalV2Tree } from '../core/v2/starting.js';
import type { EvalV2Grading } from './grading.js';
import { EvalV2Staging } from './staging.js';
import { EvalV2TreeFiles } from './treefiles.js';

/** Materializes only the selected example and applies patches with Git's strict matcher. */
export class EvalV2ProofFiles implements EvalV2ProofHost {
    constructor(
        private readonly files: EvalFiles,
        private readonly starting: Awaited<ReturnType<EvalV2Starting['resolve']>>,
        private readonly grading: EvalV2Grading,
        private readonly judging?: (
            entry: EvalV2Case,
            step: EvalV2Step,
            starting: EvalV2Tree,
            finished: string,
            signal?: AbortSignal
        ) => Promise<EvalV2JudgeGrade>
    ) {}

    async grade(entry: EvalV2Case, kind: EvalV2FileSet, signal?: AbortSignal) {
        const staging = new EvalV2Staging();
        let failed = false;
        try {
            signal?.throwIfAborted();
            const start = this.starting.get(entry.name);
            if (!start) throw new Error(`Missing starting files for ${entry.name}`);
            const directory = await staging.directory();
            const answer =
                kind !== 'starting' && !('steps' in entry) ? entry[kind] : undefined;
            const tree =
                kind !== 'starting' && answer && 'commit' in answer
                    ? start[kind]
                    : start.tree;
            if (!tree) throw new Error(`Missing ${kind} commit for ${entry.name}`);
            await new EvalV2TreeFiles(directory).write(tree);
            if (answer && 'patch' in answer) {
                const path = `${entry.directory}/${answer.patch}`;
                const patch = join(await staging.directory(), 'answer.patch');
                await writeFile(patch, await this.files.read(path));
                await this.git(directory, ['init', '--quiet', '--template='], path);
                await this.git(directory, ['apply', '--check', '--', patch], path);
                await this.git(directory, ['apply', '--', patch], path);
            }
            const step = 'steps' in entry ? entry.steps[0] : entry;
            if (!step) throw new Error(`Case ${entry.name} has no first step`);
            const scripts: EvalV2ScriptGrade = step.checks.some(
                (check) => 'run' in check
            )
                ? await this.grading.grade(
                      entry,
                      step,
                      directory,
                      '',
                      undefined,
                      signal
                  )
                : {
                      passed: true,
                      answers: [],
                      problems: [],
                      judge: step.checks.flatMap((check) =>
                          'judge' in check ? [check.id] : []
                      ),
                  };
            if (!this.judging || !step.checks.some((check) => 'judge' in check))
                return scripts;
            const judge = await this.judging(
                entry,
                step,
                start.tree,
                directory,
                signal
            );
            return new EvalV2Grade().combine(step.checks, scripts, judge);
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            await staging.cleanup().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }

    private async git(cwd: string, args: string[], path: string) {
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
                cwd,
                env: {
                    ...new RepositoryCredentials(process.env).controlEnvironment(),
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_SYSTEM: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                },
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'pipe',
            }
        );
        const message = await new Response(child.stderr).text();
        if (await child.exited) throw new Error(`${path}: ${message.trim()}`);
    }
}
