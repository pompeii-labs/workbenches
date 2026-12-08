import { expect, test } from 'bun:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import caseSchema from '../../schemas/eval/v1/case.schema.json' with { type: 'json' };
import evalSchema from '../../schemas/eval/v1/eval.schema.json' with { type: 'json' };
import gradeSchema from '../../schemas/eval/v1/grade.schema.json' with { type: 'json' };
import { GradeResult } from './core/grade.js';

test('published eval and case schemas accept the format and reject unknown fields and versions', () => {
    const schema = new Ajv2020();
    const evaluation = schema.compile(evalSchema);
    const entry = schema.compile(caseSchema);
    expect(evaluation({ spec: 1, judge: { model: 'fixture/model' } })).toBe(true);
    expect(evaluation({ spec: 1 })).toBe(true);
    expect(evaluation({ spec: 1, compare: false })).toBe(true);
    expect(evaluation({ spec: 1, compare: {} })).toBe(true);
    expect(
        evaluation({
            spec: 1,
            run: {
                trials: 3,
                parallel: 2,
                max_cost: 5,
                runtime: 'docker',
                split: 'all',
            },
            compare: { models: ['deepseek/deepseek-v4-pro', 'qwen/qwen3.8'] },
        })
    ).toBe(true);
    for (const value of [
        { spec: 2 },
        { eval: 1 },
        { spec: 1, judge: { model: 'invalid' } },
        { spec: 1, unknown: true },
        { spec: 1, run: { trials: 0 } },
        { spec: 1, compare: { models: [] } },
        { spec: 1, compare: { models: ['p/m', 'p/m'] } },
    ])
        expect(evaluation(value)).toBe(false);
    expect(entry({ fixture: 'empty-project', timeout_minutes: 0.5 })).toBe(true);
    expect(entry({ timeout_minutes: 0 })).toBe(false);
    expect(entry({ fixture: '../outside' })).toBe(false);
    for (const image of [
        'images.workbenches.dev/base/pi:1.0.0',
        `images.workbenches.dev/base/claude-code-python@sha256:${'a'.repeat(64)}`,
    ]) {
        expect(evaluation({ spec: 1, compare: { image } })).toBe(true);
        expect(entry({ compare: { image } })).toBe(true);
    }
    for (const compare of [
        { image: 'custom.invalid/image:1.0.0' },
        { image: 'images.workbenches.dev/base/pi:latest' },
        { image: 'images.workbenches.dev/base/pi:1.0.0', extra: true },
    ]) {
        expect(evaluation({ spec: 1, compare })).toBe(false);
        expect(entry({ compare })).toBe(false);
    }
    expect(entry({ compare: {} })).toBe(false);
});

test('published grade schema and parser agree on score ranges, defaults, and Unicode notes', () => {
    const validate = new Ajv2020().compile(gradeSchema);
    const values: unknown[] = [
        { verdicts: [{ id: 'check', score: 1 }] },
        { verdicts: [{ id: 'build/test_suite', score: 1 }] },
        { verdicts: [{ id: ' ', score: 1 }] },
        {
            verdicts: [
                {
                    id: 'style',
                    score: 0.5,
                    weight: 2,
                    required: false,
                    note: '🙂'.repeat(500),
                },
            ],
        },
        { verdicts: [] },
        { verdicts: [{ id: 'check', score: 1.01 }] },
        { verdicts: [{ id: 'check', score: 1, weight: 0 }] },
        { verdicts: [{ id: 'check', score: 1, extra: true }] },
        { verdicts: [{ id: 'check', score: 1, note: '🙂'.repeat(501) }] },
    ];
    for (const value of values) {
        let parsed = true;
        try {
            GradeResult.parse(value, 0);
        } catch {
            parsed = false;
        }
        expect(validate(value)).toBe(parsed);
    }
});
