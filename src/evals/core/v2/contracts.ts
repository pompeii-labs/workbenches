export interface EvalV2Runners {
    find(name: string): unknown;
}

export interface EvalV2Workbench {
    workbench: string;
    model?: string;
    instructions?: string;
    skills?: string[];
    runner_config?: string;
}

export interface EvalV2Member extends EvalV2Workbench {
    name: string;
}

export type EvalV2Setup = (
    | EvalV2Workbench
    | { runner: string; model: string; runner_config?: string; image?: string }
) & { team?: EvalV2Member[] };

export type EvalV2Check = (
    | { run: string; id?: string }
    | { judge: string; id: string }
) & { optional: boolean };

export type EvalV2Workspace =
    | { fixture: string }
    | { repository: string; commit: string };

export type EvalV2Answer = { commit: string } | { patch: string };

export interface EvalV2Step {
    prompt: string;
    checks: EvalV2Check[];
    timeoutMinutes: number;
}

export type EvalV2Case = {
    name: string;
    directory: string;
    workspace?: EvalV2Workspace;
    timeoutMinutes: number;
} & (
    | {
          prompt: string;
          checks: EvalV2Check[];
          solution?: EvalV2Answer;
          mistake?: EvalV2Answer;
      }
    | { steps: EvalV2Step[] }
);

export interface EvalV2Definition {
    spec: 2;
    directory: string;
    setups?: Record<string, EvalV2Setup>;
    baseline?: string;
    trials: number;
    parallel: number;
    max_cost?: number;
    judge?: { model: string; runner?: string; image?: string };
    cases: EvalV2Case[];
}
