import { expect, test } from 'bun:test';
import type { EvalDefinition } from './core/contracts.js';
import { evalOptions } from './core/options.js';

const minimal: EvalDefinition = { spec: 1, directory: '/evals', cases: [] };
const full: EvalDefinition = {
    ...minimal,
    run: { trials: 4, parallel: 2, max_cost: 5, runtime: 'docker', split: 'holdout' },
    compare: { models: ['example/one', 'example/two'] },
};

test('engine defaults and eval.yml run defaults resolve before CLI overrides', () => {
    expect(evalOptions(minimal, 'example/own', {})).toEqual({
        runtime: undefined,
        selection: { trials: 3, parallel: 1, split: 'all', models: ['example/own'] },
    });
    expect(evalOptions(full, 'example/own', {})).toEqual({
        runtime: 'docker',
        selection: {
            trials: 4,
            parallel: 2,
            maxCost: 5,
            split: 'holdout',
            models: ['example/one', 'example/two'],
        },
    });
    expect(
        evalOptions(full, 'example/own', {
            trials: 1,
            parallel: 3,
            maxCost: 0,
            runtime: 'local',
            split: 'train',
            vs: ['example/replacement'],
        })
    ).toEqual({
        runtime: 'local',
        selection: {
            trials: 1,
            parallel: 3,
            maxCost: 0,
            split: 'train',
            models: ['example/replacement'],
        },
    });
});

test('compare false, no-compare and vs replacement have explicit precedence', () => {
    expect(
        evalOptions({ ...full, compare: false }, 'example/own', {}).selection.models
    ).toEqual([]);
    expect(
        evalOptions(full, 'example/own', { noCompare: true }).selection.models
    ).toEqual([]);
    expect(
        evalOptions({ ...full, compare: false }, 'example/own', {
            vs: ['example/other'],
        }).selection.models
    ).toEqual(['example/other']);
    expect(() =>
        evalOptions(full, 'example/own', { vs: ['example/other'], noCompare: true })
    ).toThrow('--vs cannot be used with --no-compare');
    expect(() =>
        evalOptions(full, 'example/own', { vs: ['example/other', 'example/other'] })
    ).toThrow('unique provider/model');
});
