import type { EvalArm, EvalSplit } from './contracts.js';
import type { EvalVerdict } from './grade.js';

export interface EvalTrial {
    case: string;
    split: EvalSplit;
    arm: EvalArm;
    model: string;
    trial: number;
    passed: boolean | null;
    score: number | null;
    verdicts: EvalVerdict[];
    /** The runner's cost estimate in USD, or null when it reported none, as on a subscription. */
    agent_cost: number | null;
    judge_cost: number | null;
    cost_unknown?: true;
    /** Input counts every prompt token, including those read from or written to a cache. */
    tokens: {
        input: number;
        cache_read: number;
        cache_write: number;
        output: number;
        reasoning: number;
        judge_input: number;
        judge_output: number;
    };
    wall_time_ms: number;
    final_response_length: number;
    transcript?: string;
    judge_diff_truncated?: boolean;
    permission_rejections?: number;
    rejected_permissions?: string[];
    plain_image?: { reference: string; image: string; runtime_image: string };
    infra_failure?: {
        code?: string;
        phase: 'runner' | 'runtime' | 'check' | 'judge';
        message: string;
        before_work?: boolean;
    };
}

export interface EvalPin {
    package_digest: string;
    evals_digest: string;
    engine_version: string;
    runner: string;
    runner_version: string;
    model: string;
    route: string;
    native_provider?: string;
    native_model?: string;
    authentication_method?: string;
    runtime: string;
    image?: string;
    plain_images?: { reference: string; image: string; runtime_image: string }[];
    billing: 'subscription' | 'api' | 'none';
    spec: 1;
    started_at: string;
    local_opencode_global_config?: true;
    plain_models?: {
        model: string;
        route: string;
        native_provider: string;
        native_model: string;
        authentication_method?: string;
        runner_config: 'stripped' | 'model-connection-only';
        permission_rules?: true;
    }[];
    judge_route?: {
        model: string;
        provider: string;
        native_provider: string;
        native_model: string;
    };
}

export interface EvalCalibrationResult {
    cost_unknown?: true;
    case: string;
    passed: boolean;
    reference_passed: boolean | null;
    fixture_passed: boolean | null;
    reference_judge_score?: number;
    judge_cost: number | null;
    judge_tokens: { input: number; output: number };
    infra_failure?: { phase: 'check' | 'judge'; message: string };
}
