import { expect, test } from 'bun:test';
import { EvalReport } from '../../src/evals/core/report.js';
import { trial } from '../../src/evals/report.test.js';

test('result arithmetic serializes byte-identically for the report fixtures', () => {
    const trials = [
        trial('workbench', true),
        { ...trial('workbench', false), trial: 2 },
        trial('plain', false),
        trial('plain', true, 'unpaired'),
        {
            ...trial('workbench', true, 'ungraded'),
            passed: null,
            score: null,
            infra_failure: { phase: 'judge' as const, message: 'failed' },
        },
        trial('plain', true, 'ungraded'),
    ];
    expect(
        JSON.stringify({
            id: 'eval_fixture',
            cap_reached: false,
            trials,
            summary: new EvalReport(trials).summarize(),
        })
    ).toMatchSnapshot();
});
