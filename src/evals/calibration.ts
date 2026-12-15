import { join } from 'node:path';
import { EvalArchive } from './archive.js';
import { EvalBudget } from './core/budget.js';
import type { EvalCase, EvalStep } from './core/contracts.js';
import type { EvalFiles } from './core/files.js';
import { EvalJudge } from './core/judge.js';
import type { EvalPackage } from './core/packages.js';
import type { EvalInspection } from './core/planner.js';
import type { EvalTree } from './core/starting.js';
import type { EvalExecutionDependencies } from './execution.js';
import { EvalJudgeHost } from './judge.js';
import { EvalStaging } from './staging.js';
import { EvalStore } from './store.js';

/** Shares calibration spend across examples, never their judge runtimes or context. */
export class EvalCalibration {
    private readonly budget: EvalBudget;
    /** Holds the judge's records and screenshots, until `wb eval rm`. */
    readonly directory: string;

    constructor(
        private readonly source: EvalPackage,
        private readonly inspection: EvalInspection,
        private readonly runtime: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly files: EvalFiles,
        private readonly shared: string,
        maximum?: number
    ) {
        this.budget = new EvalBudget(maximum);
        this.directory = join(
            dependencies.home,
            'evals',
            new EvalStore(dependencies.home).createId(),
            'archives'
        );
    }

    async grade(
        entry: EvalCase,
        step: EvalStep,
        starting: EvalTree,
        finished: string,
        signal?: AbortSignal
    ) {
        const retained = join(this.directory, crypto.randomUUID());
        const staging = new EvalStaging();
        try {
            await new EvalArchive(retained).write(
                'work',
                finished,
                await staging.directory()
            );
        } finally {
            await staging.cleanup();
        }
        return new EvalJudge(
            new EvalJudgeHost(
                this.source,
                this.inspection,
                this.runtime,
                this.dependencies,
                this.files,
                this.shared,
                entry,
                starting,
                finished,
                retained
            ),
            () => this.budget.mayStart(),
            (session) => this.budget.charge(session)
        ).grade(step.prompt, [], step.checks, signal);
    }

    static sessions(cases: EvalCase[]): number {
        return cases.reduce((total, entry) => {
            const step = 'steps' in entry ? entry.steps[0] : entry;
            if (!step?.checks.some((check) => 'judge' in check)) return total;
            return (
                total +
                1 +
                (!('steps' in entry) && entry.solution ? 1 : 0) +
                (!('steps' in entry) && entry.mistake ? 1 : 0)
            );
        }, 0);
    }
}
