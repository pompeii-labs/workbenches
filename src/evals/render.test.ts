import { expect, test } from 'bun:test';
import { EvalReport } from './core/report.js';
import type { EvalPin, EvalTrial } from './core/result.js';
import { EvalRender } from './render.js';
import { trial } from './report.test.js';

const pin: EvalPin = {
    package_digest: 'fixture',
    evals_digest: 'fixture',
    engine_version: '1',
    runner: 'fixture',
    runner_version: '1',
    model: 'example/model',
    route: 'example',
    runtime: 'docker',
    billing: 'api',
    spec: 1,
    started_at: '2026-01-01',
};

test('reports an unknown-cost stop separately from reaching the cap in text and JSON', () => {
    const document = {
        id: 'eval_fixture',
        pin,
        trials: [],
        summary: new EvalReport([], []).summarize(),
        cap_reached: false,
        stopped_cost_unknown: true as const,
    };
    const text = new EvalRender(document).text();
    expect(text).toContain('Stopped because a cost was unknown');
    expect(text).not.toContain('Cost cap reached');
    expect(JSON.parse(JSON.stringify(document))).toMatchObject({
        stopped_cost_unknown: true,
        cap_reached: false,
    });
});
function render(trials: EvalTrial[], overrides: Partial<EvalPin> = {}) {
    return new EvalRender(
        {
            id: 'eval_fixture',
            pin: { ...pin, ...overrides },
            trials,
            summary: new EvalReport(trials).summarize(),
            plan: { alias: 'coder', trials: 1 },
        },
        { resultPath: '/tmp/evals/eval_fixture/result.json' }
    ).text();
}

test('renders two models, significant and nonsignificant comparisons, and Workbench failure notes', () => {
    const rows = Array.from({ length: 8 }, (_, index) => [
        trial('workbench', index !== 7, `case-${index}`),
        trial('plain', false, `case-${index}`, 'example/weak'),
        trial('plain', index !== 7, `case-${index}`, 'example/tied'),
    ]).flat();
    const failed = rows.find((entry) => entry.arm === 'workbench' && !entry.passed);
    if (!failed) throw new Error('Missing failed fixture');
    failed.verdicts[0] = {
        id: 'owner-header',
        score: 0,
        required: true,
        weight: 1,
        note: 'Missing owner header.\nAdd it before the export.',
    };
    const text = render(rows);
    expect(text).toContain('Significant: Workbench better than example/weak');
    expect(text).toContain('Holm-adjusted p = 0.03');
    expect(text).toContain('Not significant. 0 cases differed; at least 7');
    const failures = text.slice(text.indexOf('  Failures'));
    expect(failures.split('\n')[1]).toContain('Workbench');
    expect(failures.split('\n')[1]).toContain(
        'case-7   owner-header 1/1: Missing owner header. Add it before the export.'
    );
    expect(text).toContain('8 cases x 1 trial   docker');
    expect(text).toContain('95% CI');
    expect(text).toContain('Report: /tmp/evals/eval_fixture/result.json');
    expect(text).not.toContain('Plain wins');
    console.log(text);
});

test('notices appear under the header only when applicable and sensitive pin details stay in JSON', () => {
    const rows = [
        {
            ...trial('workbench', false),
            permission_rejections: 2,
            rejected_permissions: ['Write', 'external_directory'],
        },
        trial('plain', true),
    ];
    const text = render(rows, {
        runtime: 'local',
        local_opencode_global_config: true,
        plain_models: [
            {
                model: 'example/model',
                route: 'example',
                native_provider: 'example',
                native_model: 'model',
                runner_config: 'model-connection-only',
                permission_rules: true,
            },
        ],
        plain_images: [
            {
                reference: 'hidden-reference',
                image: 'hidden-digest',
                runtime_image: 'hidden-runtime',
            },
        ],
    });
    expect(text).toContain('Local expertise-only comparison');
    expect(text).toContain('Local OpenCode 1');
    expect(text).toContain(
        'Workbench: 2 permission rejections (Write, external_directory).'
    );
    expect(text.indexOf('permission rejections')).toBeLessThan(
        text.indexOf('pass rate')
    );
    for (const hidden of [
        'hidden-reference',
        'hidden-digest',
        'runner_config',
        'permission rules retained',
    ])
        expect(text).not.toContain(hidden);
    expect(render([trial('workbench', true)])).not.toMatch(
        /Failures|permission rejections|Local expertise/
    );
});

test('failure rows dim only the first failing trial transcript and keep it below its row', () => {
    const rows = [
        { ...trial('workbench', true), transcript: 'passing.txt' },
        { ...trial('workbench', false), trial: 2, transcript: 'first-failure.txt' },
        { ...trial('workbench', false), trial: 3, transcript: 'later-failure.txt' },
    ];
    const text = new EvalRender(
        {
            id: 'eval_fixture',
            pin,
            trials: rows,
            summary: new EvalReport(rows).summarize(),
        },
        {
            colors: {
                green: (text) => text,
                orange: (text) => text,
                dim: (text) => `<dim>${text}</dim>`,
            },
        }
    ).text();
    expect(text).toMatch(
        /Failures\n[^\n]*Workbench[^\n]*\n<dim> {6}first-failure\.txt<\/dim>/
    );
    expect(text).not.toContain('passing.txt');
    expect(text).not.toContain('later-failure.txt');
});

test('infrastructure has complete code, phase, slot and note, and is excluded from rates', () => {
    const text = render([
        trial('workbench', false),
        {
            ...trial('workbench', false),
            trial: 2,
            passed: null,
            score: null,
            infra_failure: {
                code: 'EVAL_JUDGE_FAILED',
                phase: 'judge',
                message: 'Judge failed',
            },
        },
    ]);
    expect(text).toMatch(/Workbench\s+0% {2}0\/1/);
    expect(text).toContain(
        '1 trial excluded: EVAL_JUDGE_FAILED (judge; greeting, Workbench trial 2): Judge failed'
    );
});

test('long labels and paths remain whole, case columns stay separated', () => {
    const name = 'long-case-name-'.repeat(8);
    const model = 'example/long-model-name';
    const text = render([
        trial('workbench', true, name),
        trial('plain', true, name, model),
    ]);
    expect(text).toContain(name);
    expect(text).toContain(model);
    expect(text).toMatch(/train\s+1\/1\s+1\/1/);
});

test('calibration reports references and fixtures without arm statistics', () => {
    const text = new EvalRender({
        id: 'eval_fixture',
        pin,
        calibration: [
            {
                case: 'greeting',
                passed: true,
                reference_passed: true,
                fixture_passed: false,
                judge_cost: 0,
                judge_tokens: { input: 0, output: 0 },
            },
        ],
    }).text();
    expect(text).toContain('Calibration passed   1/1 cases');
    expect(text).toContain('reference passed  fixture failed');
    expect(text).not.toContain('cost/pass');
    const plan = EvalRender.calibrationPlan(['greeting', 'summary'], 2, {
        model: 'example/judge',
        provider: 'example',
        native_model: 'judge',
        native_provider: 'example',
    });
    expect(plan).toContain('Reference and fixture checks; calibration, no agent calls');
    expect(plan).toContain('Judge: example/judge via example; cap: $2');
});
