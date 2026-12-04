export type EvalSplit = 'train' | 'holdout';
export type EvalArm = 'workbench' | 'plain';

export interface JudgeCriterion {
    id: string;
    weight: number;
    description: string;
}

export interface EvalRubric {
    criteria: JudgeCriterion[];
    body: string;
}

export interface EvalCase {
    name: string;
    split: EvalSplit;
    directory: string;
    prompt: string;
    check: string;
    checkFiles?: string[];
    fixture?: string;
    reference?: string;
    timeoutMinutes: number;
    rubric?: EvalRubric;
    compare?: { image: string };
}

export interface EvalDefinition {
    spec: 1;
    directory: string;
    judge?: { model: string };
    run?: {
        trials?: number;
        parallel?: number;
        max_cost?: number;
        runtime?: 'local' | 'docker';
        split?: EvalSplit | 'all';
    };
    compare?: false | { models?: string[]; image?: string };
    cases: EvalCase[];
}
