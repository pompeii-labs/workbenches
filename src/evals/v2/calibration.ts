import { join } from 'node:path';
import type { EvalFiles } from '../core/files.js';
import { EvalV2Budget } from '../core/v2/budget.js';
import type { EvalV2Case, EvalV2Step } from '../core/v2/contracts.js';
import { EvalV2Judge } from '../core/v2/judge.js';
import type { EvalV2Package } from '../core/v2/packages.js';
import type { EvalV2Inspection } from '../core/v2/planner.js';
import type { EvalV2Tree } from '../core/v2/starting.js';
import type { EvalExecutionDependencies } from '../execution.js';
import { EvalStore } from '../store.js';
import { EvalV2Archive } from './archive.js';
import { EvalV2JudgeHost } from './judge.js';
import { EvalV2Staging } from './staging.js';

/** Shares calibration spend across examples, never their judge runtimes or context. */
export class EvalV2Calibration {
    private readonly budget: EvalV2Budget;
    /** Holds the judge's records and screenshots, until `wb eval rm`. */
    readonly directory: string;

    constructor(
        private readonly source: EvalV2Package,
        private readonly inspection: EvalV2Inspection,
        private readonly runtime: string,
        private readonly dependencies: EvalExecutionDependencies,
        private readonly files: EvalFiles,
        private readonly shared: string,
        maximum?: number
    ) {
        this.budget = new EvalV2Budget(maximum);
        this.directory = join(
            dependencies.home,
            'evals',
            new EvalStore(dependencies.home).createId(),
            'archives'
        );
    }

    async grade(
        entry: EvalV2Case,
        step: EvalV2Step,
        starting: EvalV2Tree,
        finished: string,
        signal?: AbortSignal
    ) {
        const retained = join(this.directory, crypto.randomUUID());
        const staging = new EvalV2Staging();
        try {
            await new EvalV2Archive(retained).write(
                'work',
                finished,
                await staging.directory()
            );
        } finally {
            await staging.cleanup();
        }
        return new EvalV2Judge(
            new EvalV2JudgeHost(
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

    static sessions(cases: EvalV2Case[]): number {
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
