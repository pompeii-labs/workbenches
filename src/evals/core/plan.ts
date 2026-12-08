import type { EvalDefinition } from './contracts.js';
import { type EvalOverrides, evalOptions } from './options.js';
import type { EvalPin } from './result.js';
import { evalJob, selectCases } from './suite.js';

/** Pins not derivable from the eval bytes must be supplied by the embedding host. */
export type EvalHostPin = Omit<EvalPin, 'spec' | 'model'>;

export class EvalPlan {
    readonly selection;
    readonly runtime;
    readonly cases;
    readonly pin;

    constructor(
        readonly definition: EvalDefinition,
        readonly model: string,
        overrides: EvalOverrides = {}
    ) {
        const options = evalOptions(definition, model, overrides);
        this.selection = options.selection;
        this.runtime = options.runtime;
        this.cases = selectCases(definition, this.selection);
        this.pin = { spec: 1 as const, model };
    }

    get jobCount(): number {
        return (
            this.cases.length *
            (this.selection.trials ?? 3) *
            (1 + (this.selection.models?.length ?? 1))
        );
    }

    *jobs() {
        for (let index = 0; index < this.jobCount; index++) {
            const job = evalJob(this.cases, this.selection, index);
            yield { ...job, model: job.model ?? this.model };
        }
    }

    document(alias: string, pin: EvalPin, calibrate: boolean) {
        const models = calibrate ? [] : (this.selection.models ?? []);
        return {
            cases: this.cases.map((entry) => ({
                name: entry.name,
                split: entry.split,
            })),
            alias,
            arms: [
                { arm: 'workbench', model: pin.model },
                ...models.map((model) => ({ arm: 'plain', model })),
            ],
            trials: this.selection.trials ?? 3,
            parallel: this.selection.parallel,
            max_cost: this.selection.maxCost ?? null,
            calibrate,
            comparison_scope:
                pin.runtime === 'local' ? 'expertise-only' : 'expertise-and-runtime',
            judge_model: this.cases.some((entry) => entry.rubric)
                ? (this.definition.judge?.model ?? null)
                : null,
        };
    }
}
