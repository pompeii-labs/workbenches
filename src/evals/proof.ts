import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalCase, EvalStep } from './core/contracts.js';
import type { EvalFiles } from './core/files.js';
import { EvalGrade } from './core/grading.js';
import type { EvalJudgeGrade } from './core/judge.js';
import type { EvalFileSet, EvalProofHost } from './core/proof.js';
import type { EvalScriptGrade } from './core/scripts.js';
import type { EvalStarting, EvalTree } from './core/starting.js';
import type { EvalGrading } from './grading.js';
import { EvalPatch } from './patch.js';
import { EvalStaging } from './staging.js';
import { EvalTreeFiles } from './treefiles.js';

/** Materializes only the selected example and applies patches with Git's strict matcher. */
export class EvalProofFiles implements EvalProofHost {
    constructor(
        private readonly files: EvalFiles,
        private readonly starting: Awaited<ReturnType<EvalStarting['resolve']>>,
        private readonly grading: EvalGrading,
        private readonly judging?: (
            entry: EvalCase,
            step: EvalStep,
            starting: EvalTree,
            finished: string,
            signal?: AbortSignal
        ) => Promise<EvalJudgeGrade>
    ) {}

    async grade(entry: EvalCase, kind: EvalFileSet, signal?: AbortSignal) {
        const staging = new EvalStaging();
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
            await new EvalTreeFiles(directory).write(tree);
            if (answer && 'patch' in answer) {
                const path = `${entry.directory}/${answer.patch}`;
                const patch = join(await staging.directory(), 'answer.patch');
                await writeFile(patch, await this.files.read(path));
                await new EvalPatch(patch, path).apply(directory);
            }
            const step = 'steps' in entry ? entry.steps[0] : entry;
            if (!step) throw new Error(`Case ${entry.name} has no first step`);
            const scripts: EvalScriptGrade = step.checks.some((check) => 'run' in check)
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
            return new EvalGrade().combine(step.checks, scripts, judge);
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            await staging.cleanup().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }
}
