import type { EvalDefinition } from './contracts.js';
import { WorkbenchError } from './error.js';
import type { EvalSelection } from './suite.js';

export interface EvalOverrides {
    trials?: number;
    parallel?: number;
    maxCost?: number;
    runtime?: string;
    split?: string;
    vs?: string[];
    noCompare?: boolean;
    cases?: string[];
}

/** Resolves invocation settings once, before runtime selection or route preparation. */
export function evalOptions(
    definition: EvalDefinition,
    model: string,
    overrides: EvalOverrides
) {
    if (overrides.noCompare && overrides.vs?.length)
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            '--vs cannot be used with --no-compare'
        );
    const split = overrides.split ?? definition.run?.split ?? 'all';
    if (split !== 'train' && split !== 'holdout' && split !== 'all')
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            'split must be train, holdout, or all'
        );
    const models = overrides.noCompare
        ? []
        : overrides.vs?.length
          ? overrides.vs
          : definition.compare === false
            ? []
            : (definition.compare?.models ?? [model]);
    if (
        models.some((id) => !/^[^\s/]+\/[^\s]+$/.test(id)) ||
        new Set(models).size !== models.length
    )
        throw new WorkbenchError(
            'EVAL_OPTIONS_INVALID',
            '--vs requires unique provider/model ids'
        );
    const maxCost = overrides.maxCost ?? definition.run?.max_cost;
    const selection: EvalSelection = {
        trials: overrides.trials ?? definition.run?.trials ?? 3,
        parallel: overrides.parallel ?? definition.run?.parallel ?? 1,
        split,
        models,
        ...(overrides.cases ? { cases: overrides.cases } : {}),
        ...(maxCost !== undefined ? { maxCost } : {}),
    };
    return { selection, runtime: overrides.runtime ?? definition.run?.runtime };
}
