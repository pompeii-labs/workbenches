export interface EvalV2Charge {
    billing: 'api' | 'subscription' | 'none';
    cost: number | null;
    estimate: number | null;
}

export interface EvalV2Sum {
    total: number | null;
    known: number;
}

export interface EvalV2ResultCheck {
    id: string;
    source: 'script' | 'judge';
    optional: boolean;
}

export interface EvalV2ResultAnswer extends EvalV2ResultCheck {
    pass: boolean | null;
    note?: string | null;
    reason?: string | null;
    evidence: string[];
}

export interface EvalV2ResultStep {
    answers: EvalV2ResultAnswer[];
    ended: string;
    agent: EvalV2Charge;
    judge: EvalV2Charge;
    tokens: {
        input: number;
        output: number;
        cache_read: number;
        cache_write: number;
        reasoning: number;
        judge_input: number;
        judge_output: number;
    };
    time_ms: number;
    rejected_permissions: string[];
    work: { key: string; omitted: string[] } | null;
    final_reply: string | null;
    transcript: string | null;
    tool_output: string | null;
    judge_records?: string[];
    judge_transcripts?: string[];
    judge_tool_output?: string[];
    judge_evidence?: string[];
}

export interface EvalV2ResultAttempt {
    case: string;
    setup: string;
    number: number;
    tries: number;
    status: 'graded' | 'ungraded' | 'broken' | 'not_run';
    reason: string | null;
    steps: EvalV2ResultStep[];
}

export interface EvalV2ResultSetup {
    name: string;
    kind: 'self' | 'release' | 'candidate' | 'plain';
    reference: string;
    version: string | null;
    digest: string;
    runner: string;
    runner_version: string;
    model: string;
    route: {
        provider: string;
        nativeProvider: string;
        nativeModel: string;
        authenticationMethod?: string;
    };
    image: string | null;
    swaps: {
        model?: string;
        instructions?: string;
        skills?: string[];
        runner_config?: string;
    };
}

export interface EvalV2ResultCase {
    name: string;
    digest: string;
    starting_commit: string | null;
    proving: {
        status: 'passed' | 'failed' | 'broken' | 'not_run';
        reason: string | null;
    };
    steps: { prompt: string; checks: EvalV2ResultCheck[] }[];
}

export interface EvalV2ResultData {
    id: string;
    /** The evaluated package, whatever its setups are called. */
    workbench: { name: string; version: string };
    engine_version: string;
    started_at: string;
    ended_at: string | null;
    status: 'running' | 'completed' | 'cancelled' | 'failed';
    options: {
        trials: number;
        parallel: number;
        max_cost: number | null;
        runtime: string;
    };
    /** Array order is the selected setup order. */
    setups: EvalV2ResultSetup[];
    baseline: string | null;
    judge?: {
        model: string;
        route: EvalV2ResultSetup['route'];
        image: string | null;
        instructions_version: string;
    };
    cases: EvalV2ResultCase[];
    attempts: EvalV2ResultAttempt[];
}

export interface EvalV2SetupSummary {
    setup: string;
    score: number | null;
    passed: number;
    graded: number;
    yes: number;
    checks: number;
    cost: EvalV2Sum;
    agent_cost: EvalV2Sum;
    judge_cost: EvalV2Sum;
    agent_estimate: EvalV2Sum;
    judge_estimate: EvalV2Sum;
    subscription: boolean;
    /** The agent's cost per pass, with subscription work at its API price. */
    cost_per_pass: number | null;
    median_time_ms: number | null;
}

export interface EvalV2Comparison {
    setup: string;
    baseline: string;
    verdict: 'better' | 'worse' | 'unclear';
    reason: string | null;
    paired_cases: number;
    omitted_cases: string[];
    up: number;
    down: number;
    stayed: number;
    difference: number;
    p_value: number;
    adjusted_p: number;
    method: 'exact' | 'monte-carlo';
    draws: number;
    seed?: number;
    minimum_changed_cases: number;
    disagreement: boolean;
}

/** The best setup: most passes, then score, then the agent's price, then speed. */
export interface EvalV2Winner {
    setup: string | null;
    /** What decided it, or why no setup won. */
    reason:
        | 'passes'
        | 'score'
        | 'cost'
        | 'time'
        | 'one_setup'
        | 'no_passes'
        | 'different_cases'
        | 'unknown_cost'
        | 'tie';
    /** True until enough cases show that the win is unlikely to be luck. */
    early: boolean;
}

export interface EvalV2Summary {
    winner: EvalV2Winner;
    attempts: {
        case: string;
        setup: string;
        number: number;
        score: number | null;
        passed: boolean | null;
    }[];
    setups: EvalV2SetupSummary[];
    cases: {
        case: string;
        setups: {
            setup: string;
            score: number | null;
            graded: number;
            passed: number;
        }[];
    }[];
    checks: {
        case: string;
        step: number;
        id: string;
        setups: { setup: string; passed: number; graded: number }[];
    }[];
    comparisons: EvalV2Comparison[];
    changes: {
        case: string;
        step: number;
        id: string;
        setup: string;
        kind: 'now_failing' | 'fixed';
        reason: string | null;
    }[];
    cost: EvalV2Sum;
    agent_cost: EvalV2Sum;
    judge_cost: EvalV2Sum;
    count_order_differs: boolean;
}

export interface EvalV2ResultDocument extends EvalV2ResultData {
    spec: 2;
    summary: EvalV2Summary;
}
