export interface EvalRunners {
    find(name: string): unknown;
}

export interface EvalWorkbench {
    workbench: string;
    model?: string;
    instructions?: string;
    skills?: string[];
    runner_config?: string;
}

export interface EvalMember extends EvalWorkbench {
    name: string;
}

export type EvalSetup = (
    | EvalWorkbench
    | { runner: string; model: string; runner_config?: string; image?: string }
) & { team?: EvalMember[] };

export type EvalCheck = (
    | { run: string; id?: string }
    | { judge: string; id: string }
) & { optional: boolean };

export type EvalCaseWorkspace =
    | { fixture: string }
    | { repository: string; commit: string };

export type EvalAnswer = { commit: string } | { patch: string };

export interface EvalStep {
    prompt: string;
    checks: EvalCheck[];
    timeoutMinutes: number;
}

export type EvalCase = {
    name: string;
    directory: string;
    workspace?: EvalCaseWorkspace;
    timeoutMinutes: number;
} & (
    | {
          prompt: string;
          checks: EvalCheck[];
          solution?: EvalAnswer;
          mistake?: EvalAnswer;
      }
    | { steps: EvalStep[] }
);

export interface EvalDefinition {
    spec: 2;
    directory: string;
    setups?: Record<string, EvalSetup>;
    baseline?: string;
    trials: number;
    parallel: number;
    max_cost?: number;
    judge?: { model: string; runner?: string; image?: string };
    cases: EvalCase[];
}
