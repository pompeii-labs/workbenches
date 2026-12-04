import { expect, test } from 'bun:test';
import type { EvalDefinition } from './core/contracts.js';
import { EvalJudgeFailure } from './core/judgefailure.js';
import type { EvalTrial } from './core/result.js';
import { EvalSuite } from './core/suite.js';

const definition: EvalDefinition = {
    spec: 1,
    directory: '/package/evals',
    cases: [
        {
            name: 'write-file',
            split: 'train',
            directory: '/package/evals/train/write-file',
            prompt: 'Write a file',
            check: '/check',
            timeoutMinutes: 1,
            reference: '/reference',
        },
    ],
};
const success: EvalTrial = {
    case: 'write-file',
    split: 'train',
    arm: 'workbench',
    model: 'example/model',
    trial: 1,
    passed: true,
    score: 1,
    verdicts: [{ id: 'check', score: 1, weight: 1, required: true }],
    agent_cost: 1,
    judge_cost: 0,
    tokens: {
        input: 10,
        cache_read: 0,
        cache_write: 0,
        output: 10,
        reasoning: 0,
        judge_input: 0,
        judge_output: 0,
    },
    wall_time_ms: 10,
    final_response_length: 10,
};

test('runs three trials per arm, bounds parallelism, and stops new work at the cap', async () => {
    let active = 0;
    let maximum = 0;
    const host = {
        async trial(_entry: unknown, arm: EvalTrial['arm'], trial: number) {
            active++;
            maximum = Math.max(maximum, active);
            await Promise.resolve();
            active--;
            return { ...success, arm, trial };
        },
        async calibrate() {
            return { referencePassed: true, fixturePassed: false };
        },
    };
    const suite = new EvalSuite(definition, host);
    expect((await suite.run({})).trials.length).toBe(6);
    expect((await suite.run({ maxCost: 1 })).trials.length).toBe(1);
    expect((await suite.run({ maxCost: 0 })).trials.length).toBe(0);
    expect((await suite.run({ maxCost: 0, trials: 100000000 })).trials.length).toBe(0);
    await suite.run({ parallel: 2 });
    expect(maximum).toBe(2);
});

test('retries a pre-work infrastructure failure once and never retries failed work', async () => {
    let calls = 0;
    const suite = new EvalSuite(definition, {
        async trial() {
            calls++;
            return {
                ...success,
                passed: null,
                score: null,
                final_response_length: 0,
                tokens: {
                    input: 0,
                    cache_read: 0,
                    cache_write: 0,
                    output: 0,
                    reasoning: 0,
                    judge_input: 0,
                    judge_output: 0,
                },
                infra_failure: {
                    phase: 'runtime',
                    message: 'Unavailable',
                    before_work: true,
                },
            };
        },
        async calibrate() {
            return { referencePassed: true, fixturePassed: false };
        },
    });
    expect((await suite.run({ trials: 1, models: [] })).trials.length).toBe(2);
    expect(calls).toBe(2);
    const failed = new EvalSuite(definition, {
        async trial() {
            calls++;
            return { ...success, passed: false, score: 0 };
        },
        async calibrate() {
            return { referencePassed: true, fixturePassed: false };
        },
    });
    expect((await failed.run({ trials: 1, models: [] })).trials.length).toBe(1);
    expect(calls).toBe(3);
});

test('interleaves all models per case and trial so capped runs preserve pairing', async () => {
    const order: string[] = [];
    const suite = new EvalSuite(definition, {
        async trial(entry, arm, number, model) {
            order.push(`${entry.name}/${number}/${arm}/${model ?? 'own'}`);
            return { ...success, arm, model: model ?? 'example/own', trial: number };
        },
        async calibrate() {
            return { referencePassed: true, fixturePassed: false };
        },
    });
    const result = await suite.run({
        trials: 3,
        models: ['example/one', 'example/two'],
        maxCost: 4,
    });
    expect(order).toEqual([
        'write-file/1/workbench/own',
        'write-file/1/plain/example/one',
        'write-file/1/plain/example/two',
        'write-file/2/workbench/own',
    ]);
    expect(result.capReached).toBe(true);
    expect(result.trials).toHaveLength(4);
});

test('calibration rejects references that fail and fixtures that already work without agent calls', async () => {
    let trials = 0;
    const result = async (referencePassed: boolean, fixturePassed: boolean) =>
        new EvalSuite(definition, {
            async trial() {
                trials++;
                return success;
            },
            async calibrate() {
                return { referencePassed, fixturePassed };
            },
        }).calibrate({});
    expect((await result(true, false))[0]?.passed).toBe(true);
    expect((await result(false, false))[0]?.passed).toBe(false);
    expect((await result(true, true))[0]?.passed).toBe(false);
    expect(trials).toBe(0);
});

test('calibration rejects a low judge score and preserves judge infrastructure usage', async () => {
    const entry = definition.cases[0];
    if (!entry) throw new Error('Missing calibration fixture');
    const judged = {
        ...definition,
        cases: [
            {
                ...entry,
                rubric: {
                    criteria: [{ id: 'clarity', weight: 1, description: 'Clear' }],
                    body: 'Reward clarity',
                },
            },
        ],
    };
    let calls = 0;
    const host = {
        async trial() {
            throw new Error('Calibration must not call the agent');
        },
        async calibrate() {
            calls++;
            return {
                referencePassed: true,
                fixturePassed: false,
                referenceJudgeScore: 0.79,
                judgeCost: 0.01,
                judgeInputTokens: 20,
                judgeOutputTokens: 10,
            };
        },
    };
    expect((await new EvalSuite(judged, host).calibrate({}))[0]).toMatchObject({
        passed: false,
        reference_judge_score: 0.79,
        judge_cost: 0.01,
    });
    expect(
        (await new EvalSuite(judged, host).calibrate({ maxCost: 0 }))[0]?.passed
    ).toBe(false);
    expect(calls).toBe(1);
    const failed = await new EvalSuite(judged, {
        ...host,
        async calibrate() {
            throw new EvalJudgeFailure(0.04, 30, 15);
        },
    }).calibrate({});
    expect(failed[0]).toMatchObject({
        passed: false,
        reference_passed: null,
        judge_cost: 0.04,
        judge_tokens: { input: 30, output: 15 },
        infra_failure: { phase: 'judge' },
    });
});
