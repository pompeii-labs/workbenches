import { WorkbenchError } from '../error.js';
import type { EvalV2Case, EvalV2Definition } from './contracts.js';

export interface EvalV2Overrides {
    cases?: string[];
    setups?: string[];
    trials?: number;
    parallel?: number;
    maxCost?: number;
}

/** Resolves CLI choices without inheriting spec 1 splits or comparison arms. */
export class EvalV2Selection {
    readonly cases: EvalV2Case[];
    readonly trials: number;
    readonly parallel: number;
    readonly maxCost: number | undefined;

    constructor(
        definition: EvalV2Definition,
        readonly overrides: EvalV2Overrides
    ) {
        this.cases = definition.cases.filter(
            (entry) => !overrides.cases?.length || overrides.cases.includes(entry.name)
        );
        for (const name of overrides.cases ?? [])
            if (!definition.cases.some((entry) => entry.name === name))
                this.fail(`Unknown case: ${name}`);
        this.trials = overrides.trials ?? definition.trials;
        this.parallel = overrides.parallel ?? definition.parallel;
        this.maxCost = overrides.maxCost ?? definition.max_cost;
        for (const [key, value] of [
            ['trials', this.trials],
            ['parallel', this.parallel],
        ] as const)
            if (!Number.isSafeInteger(value) || value <= 0)
                this.fail(`${key} must be a positive integer`);
        if (
            this.maxCost !== undefined &&
            (!Number.isFinite(this.maxCost) || this.maxCost < 0)
        )
            this.fail('max-cost must be finite and nonnegative');
    }

    setups<T>(setups: Record<string, T>, baseline?: string): Array<[string, T]> {
        for (const name of this.overrides.setups ?? [])
            if (!Object.hasOwn(setups, name)) this.fail(`Unknown setup: ${name}`);
        return Object.entries(setups).filter(
            ([name]) =>
                !this.overrides.setups?.length ||
                name === baseline ||
                this.overrides.setups.includes(name)
        );
    }

    get judgeSessions(): number {
        return this.cases.reduce(
            (total, entry) =>
                total +
                ('steps' in entry ? entry.steps : [entry]).filter((step) =>
                    step.checks.some((check) => 'judge' in check)
                ).length,
            0
        );
    }

    private fail(message: string): never {
        throw new WorkbenchError('EVAL_OPTIONS_INVALID', message);
    }
}
