import { EvalV2Result } from '../src/evals/core/v2/result.js';
import type { EvalV2ResultAttempt } from '../src/evals/core/v2/resulttypes.js';

export const evalId = 'wbe_abcdefghijklmnopqrstuvwx';
export const attemptId = '11111111-1111-4111-8111-111111111111';
const digest = `sha256:${'a'.repeat(64)}`;
export const route = {
    provider: 'example',
    nativeProvider: 'example',
    nativeModel: 'model',
};
export const setup = {
    name: 'next',
    kind: 'self' as const,
    reference: 'example/expert',
    version: '1.0.0',
    digest,
    runner: 'pi',
    runner_version: '1',
    model: 'example/model',
    route,
    image: null,
    swaps: {},
};
export function localResult(attempts?: EvalV2ResultAttempt[]) {
    return EvalV2Result.build({
        id: 'eval_11111111-1111-4111-8111-111111111111',
        workbench: { name: 'expert', version: '1.0.0' },
        engine_version: '1',
        started_at: '2026-12-01T00:00:00Z',
        ended_at: '2026-12-01T00:01:00Z',
        status: 'completed',
        options: { trials: 1, parallel: 1, max_cost: 20, runtime: 'docker' },
        setups: [setup],
        baseline: null,
        cases: [
            {
                name: 'example',
                digest,
                starting_commit: null,
                proving: { status: 'passed', reason: null },
                steps: [
                    {
                        prompt: 'Work',
                        checks: [{ id: 'works', source: 'script', optional: false }],
                    },
                ],
            },
        ],
        attempts: attempts ?? [
            {
                case: 'example',
                setup: 'next',
                number: 1,
                tries: 1,
                status: 'graded',
                reason: null,
                steps: [
                    {
                        answers: [
                            {
                                id: 'works',
                                source: 'script',
                                optional: false,
                                pass: true,
                                evidence: [],
                            },
                        ],
                        ended: 'completed',
                        agent: { billing: 'api', cost: 0.1, estimate: null },
                        judge: { billing: 'none', cost: 0, estimate: null },
                        tokens: {
                            input: 1,
                            output: 1,
                            cache_read: 0,
                            cache_write: 0,
                            reasoning: 0,
                            judge_input: 0,
                            judge_output: 0,
                        },
                        time_ms: 1000,
                        rejected_permissions: [],
                        work: null,
                        final_reply: null,
                        transcript: null,
                        tool_output: null,
                    },
                ],
            },
        ],
    });
}
export function cloudResult() {
    const document = localResult();
    return {
        ...document,
        id: evalId,
        cases: document.cases.map((entry) => ({
            ...entry,
            steps: entry.steps.map(() => ({})),
        })),
        attempts: document.attempts.map((row) => ({
            ...row,
            steps: row.steps.map(
                ({
                    work: _work,
                    final_reply: _reply,
                    transcript: _transcript,
                    tool_output: _output,
                    ...step
                }) => ({ ...step, files: ['work', 'judge_records'] })
            ),
        })),
    };
}
export function plan() {
    return {
        spec: 2,
        workbench: { name: 'example/expert', version: '1.0.0' },
        runtime: 'daytona',
        cases: [
            {
                name: 'example',
                digest,
                start: { kind: 'empty' },
                steps: [{ timeout_minutes: 30, judge: false }],
            },
        ],
        setups: [setup],
        baseline: null,
        comparison_reason: null,
        order: [{ case: 'example', setup: 'next', trial: 1 }],
        trials: 1,
        parallel: 1,
        max_cost_usd: 20,
        counts: { attempts_per_setup: 1, agent_sessions: 1, judge_sessions: 0 },
        sandbox_hours: 1,
        judge: null,
    };
}
/** A listed attempt: its steps carry answers, its files are listed beside them. */
export function listedAttempt() {
    return {
        id: attemptId,
        case: 'example',
        setup: 'next',
        trial: 1,
        status: 'graded',
        retry_of: null,
        reason: null,
        agent_cost_usd: 0.1,
        judge_cost_usd: 0,
        result: {
            steps: [
                {
                    answers: [
                        {
                            id: 'works',
                            source: 'script',
                            optional: false,
                            pass: true,
                            evidence: [],
                        },
                    ],
                    problems: [],
                    ended: 'completed',
                    time_ms: 1000,
                    tokens: {
                        input: 1,
                        output: 1,
                        cache_read: 0,
                        cache_write: 0,
                        reasoning: 0,
                        cost: 0.1,
                    },
                    rejected_permissions: 0,
                    omitted: ['work/outside'],
                },
            ],
        },
        files: ['work', 'reply', 'judge_records', 'judge_records.1.2'],
    };
}
export function evaluation(status = 'completed') {
    return {
        id: evalId,
        status,
        progress: {
            pending: 0,
            running: 0,
            grading: 0,
            graded: 1,
            ungraded: 0,
            broken: 0,
            not_run: 0,
        },
        cost_usd: 0.1,
        cost_unknown: false,
        max_cost_usd: 20,
        stop_reason: null,
        workbench_id: 'fake-workbench',
        version_id: 'fake-version',
        workbench: 'example/expert',
        version: '1.0.0' as string | null,
        created_at: '2026-12-01T00:00:00Z',
        plan: plan(),
        result: status === 'running' || status === 'queued' ? null : cloudResult(),
    };
}

export function failedLocalResult() {
    const first = localResult().attempts[0];
    const step = first?.steps[0];
    if (!first || !step) throw new Error('Missing fixture');
    return localResult(
        [false, null].map((pass, index) => ({
            ...first,
            number: index + 1,
            status: pass === null ? 'ungraded' : 'graded',
            reason: pass === null ? 'Judge unresolved.' : null,
            steps: [
                {
                    ...step,
                    answers: [
                        {
                            id: 'works',
                            source: 'script',
                            optional: false,
                            pass,
                            reason:
                                pass === null ? 'Required unclear.' : 'Required no.',
                            evidence: [],
                        },
                    ],
                },
            ],
        }))
    );
}

export function failingCloudResult() {
    const document = cloudResult();
    const row = document.attempts[0];
    const step = row?.steps[0];
    if (!row || !step) throw new Error('Missing fixture');
    return {
        ...document,
        attempts: [
            {
                ...row,
                status: 'ungraded',
                reason: 'Unresolved',
                steps: [
                    {
                        ...step,
                        answers: [
                            {
                                id: 'no-check',
                                optional: false,
                                source: 'script',
                                pass: false,
                                reason: 'No reason',
                                evidence: [],
                            },
                            {
                                id: 'unclear-check',
                                optional: false,
                                source: 'judge',
                                pass: null,
                                reason: 'Unclear reason',
                                evidence: [],
                            },
                            {
                                id: 'optional-check',
                                optional: true,
                                source: 'judge',
                                pass: false,
                                reason: 'Optional reason',
                                evidence: [],
                            },
                        ],
                    },
                ],
            },
            { ...row, number: 2 },
        ],
    };
}
