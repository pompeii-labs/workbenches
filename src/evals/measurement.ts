import { join } from 'node:path';
import type { ResolvedWorkbench } from '../types.js';
import { EvalAttempt } from './attempt.js';
import type { EvalFiles } from './core/files.js';
import { EvalGrade } from './core/grading.js';
import { EvalJudge } from './core/judge.js';
import type { EvalPackage } from './core/packages.js';
import type { EvalBuiltSetup, EvalInspection } from './core/planner.js';
import type { EvalResultAttempt } from './core/resulttypes.js';
import type { EvalTree } from './core/starting.js';
import type { EvalAttemptHost } from './core/suite.js';
import type { EvalExecutionDependencies } from './execution.js';
import { EvalGrading } from './grading.js';
import { EvalJudgeHost } from './judge.js';
import { EvalRecords } from './records.js';

/** Runs one scheduled slot, with isolated scripts followed by blind judging. */
export class EvalMeasurement implements EvalAttemptHost {
    constructor(
        private readonly id: string,
        private readonly self: ResolvedWorkbench,
        private readonly setups: EvalBuiltSetup[],
        private readonly trees: ReadonlyMap<string, { tree: EvalTree }>,
        private readonly runtime: string,
        private readonly files: EvalFiles,
        private readonly shared: string,
        private readonly dependencies: (
            setup: EvalBuiltSetup
        ) => EvalExecutionDependencies,
        private readonly judge?: {
            source: EvalPackage;
            inspection: EvalInspection;
            dependencies: EvalExecutionDependencies;
        }
    ) {}

    async run(...[slot, tries, charge, signal]: Parameters<EvalAttemptHost['run']>) {
        const setup = this.setups.find((setup) => setup.name === slot.setup);
        const starting = this.trees.get(slot.entry.name)?.tree;
        if (!setup || !starting)
            throw new Error('Missing planned setup or starting files');
        const dependencies = this.dependencies(setup);
        const directory = join(dependencies.home, 'evals', this.id);
        const name = `${slot.entry.name}.${slot.setup}.${slot.trial}.${tries}`;
        const agent = new EvalAttempt(
            slot.entry,
            setup,
            starting,
            this.runtime,
            dependencies,
            { evalId: this.id, attempt: name }
        );
        const row: EvalResultAttempt = {
            case: slot.entry.name,
            setup: slot.setup,
            number: slot.trial,
            tries,
            status: 'graded',
            reason: null,
            steps: [],
        };
        const steps = 'steps' in slot.entry ? slot.entry.steps : [slot.entry];
        let number = 0;
        let chargedSteps = 0;
        try {
            await agent.run(
                signal,
                async (result) => {
                    if (agent.runnerVersion)
                        setup.record.runnerVersion = agent.runnerVersion;
                    const index = number++;
                    const step = steps[index];
                    if (!step) throw new Error('Unknown step');
                    const key = `records/${name}/${index + 1}`;
                    const scripts = await new EvalGrading(
                        this.self,
                        this.files,
                        this.shared,
                        dependencies
                    )
                        .grade(
                            slot.entry,
                            step,
                            result.files,
                            result.finalResponse,
                            result.output,
                            signal
                        )
                        .catch((error) => ({
                            passed: null,
                            answers: [],
                            problems: [
                                {
                                    check: 'scripts',
                                    message:
                                        error instanceof Error
                                            ? error.message
                                            : String(error),
                                    output: '',
                                },
                            ],
                            judge: [],
                        }));
                    const judge =
                        this.judge && step.checks.some((check) => 'judge' in check)
                            ? await new EvalJudge(
                                  new EvalJudgeHost(
                                      this.judge.source,
                                      this.judge.inspection,
                                      this.runtime,
                                      this.judge.dependencies,
                                      this.files,
                                      this.shared,
                                      slot.entry,
                                      starting,
                                      result.files,
                                      join(directory, key, 'judge'),
                                      result.finalResponse,
                                      result.output
                                  ),
                                  () => true,
                                  (session) =>
                                      charge(
                                          session.charge ?? {
                                              billing: 'api',
                                              cost: session.cost,
                                              estimate: session.cost,
                                          },
                                          `judge ${slot.entry.name}/${slot.setup}/${slot.trial}/step ${index + 1}`
                                      )
                              ).grade(
                                  step.prompt,
                                  steps.slice(0, index).map((step) => step.prompt),
                                  step.checks,
                                  signal
                              )
                            : undefined;
                    const grade = judge
                        ? new EvalGrade().combine(step.checks, scripts, judge)
                        : scripts;
                    row.steps.push(
                        await new EvalRecords(directory).step(key, result, grade, judge)
                    );
                    if (grade.passed === null) {
                        row.status = 'ungraded';
                        row.reason =
                            grade.problems
                                .map((problem) => problem.message)
                                .join('; ') || 'Checks remain open';
                    }
                },
                (cost) =>
                    charge(
                        cost,
                        `agent ${slot.entry.name}/${slot.setup}/${slot.trial}/step ${++chargedSteps}`
                    )
            );
        } catch (error) {
            row.status = 'broken';
            row.reason = error instanceof Error ? error.message : String(error);
            if (agent.unfinished)
                row.steps.push(
                    await new EvalRecords(directory).step(
                        `records/${name}/${row.steps.length + 1}`,
                        agent.unfinished,
                        { passed: null, answers: [], problems: [], judge: [] }
                    )
                );
        }
        return { attempt: row, beforeWork: !agent.didWork && row.status === 'broken' };
    }
}
