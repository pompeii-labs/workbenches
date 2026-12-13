import type {
    EvalV2ResultAttempt,
    EvalV2ResultData,
} from '../../../src/evals/core/v2/resulttypes.js';

export function at<T>(values: T[], index = 0): T {
    const value = values[index];
    if (value === undefined) throw new Error(`Missing fixture element ${index}`);
    return value;
}

export function attempt(
    name: string,
    setup: string,
    pass: boolean,
    number = 1
): EvalV2ResultAttempt {
    return {
        case: name,
        setup,
        number,
        tries: 1,
        status: 'graded',
        reason: null,
        steps: [
            {
                answers: [
                    {
                        id: 'builds',
                        source: 'script',
                        pass,
                        optional: false,
                        reason: pass ? null : 'did not build',
                        evidence: [],
                    },
                ],
                ended: 'completed',
                agent: { billing: 'api', cost: 0.1, estimate: null },
                judge: { billing: 'api', cost: 0.1, estimate: null },
                tokens: {
                    input: 20,
                    output: 5,
                    cache_read: 10,
                    cache_write: 2,
                    reasoning: 0,
                    judge_input: 4,
                    judge_output: 1,
                },
                time_ms: 60000,
                rejected_permissions: [],
                work: { key: 'work/key', omitted: ['node_modules'] },
                final_reply: 'reply/key',
                transcript: 'transcript/key',
                tool_output: 'tools/key',
            },
        ],
    };
}

export function data(count: number): EvalV2ResultData {
    const identity = {
        kind: 'self' as const,
        reference: 'self',
        version: '0.2.0',
        digest: `sha256:${'a'.repeat(64)}`,
        runner: 'fixture',
        runner_version: '1.0.0',
        model: 'fixture/model',
        route: {
            provider: 'fixture',
            nativeProvider: 'fixture',
            nativeModel: 'model',
            authenticationMethod: 'api',
        },
        image: null,
        swaps: {},
    };
    return {
        id: 'example',
        workbench: { name: 'example/app', version: '0.2.0' },
        engine_version: '1.12.0',
        started_at: '2026-12-01T00:00:00Z',
        ended_at: '2026-12-01T01:00:00Z',
        status: 'completed',
        options: { trials: 3, parallel: 1, max_cost: null, runtime: 'local' },
        baseline: 'last',
        setups: [
            { name: 'next', ...identity },
            {
                ...identity,
                name: 'last',
                kind: 'release',
                reference: 'example/app',
                version: '0.1.0',
            },
        ],
        cases: Array.from({ length: count }, (_, index) => ({
            name: `case${index}`,
            digest: `sha256:${'b'.repeat(64)}`,
            starting_commit: null,
            proving: { status: 'not_run', reason: 'not requested' },
            steps: [
                {
                    prompt: 'Build the app',
                    checks: [{ id: 'builds', optional: false, source: 'script' }],
                },
            ],
        })),
        attempts: [],
    };
}
