import { expect, test } from 'bun:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../../schemas/eval/v2/result.schema.json' with { type: 'json' };
import { EvalV2Result } from '../../../src/evals/core/v2/result.js';
import { EvalV2Report } from '../../../src/evals/v2/report.js';
import { at, attempt, data } from './resultfixture.js';

test('all document variants retain identity, proving, artifacts and usage', () => {
    const validate = new Ajv2020({ strict: true }).compile(schema);
    for (const status of ['running', 'completed', 'cancelled', 'failed'] as const) {
        for (const kind of ['self', 'release', 'candidate', 'plain'] as const) {
            const input = data(1);
            input.status = status;
            input.ended_at = status === 'running' ? null : input.ended_at;
            at(input.setups).kind = kind;
            at(input.setups).image = `example/image@sha256:${'a'.repeat(64)}`;
            at(input.setups).swaps = {
                model: 'other/model',
                instructions: 'variants/short.md',
                skills: ['variants/search', 'review'],
                runner_config: 'variants/runner',
            };
            input.judge = {
                model: 'judge/model',
                route: at(input.setups).route,
                image: null,
                instructions_version: '1',
            };
            at(input.cases).starting_commit = 'a'.repeat(40);
            at(input.cases).proving = { status: 'passed', reason: null };
            const row = attempt('case0', 'next', true);
            at(row.steps).answers.push({
                id: 'judged',
                source: 'judge',
                optional: true,
                pass: false,
                note: 'Needs work',
                reason: 'Missing example',
                evidence: ['README.md:3', 'The example was not added.'],
            });
            at(row.steps).rejected_permissions = ['shell'];
            input.attempts = [row];
            const result = EvalV2Result.build(input);
            expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
            expect(EvalV2Result.parse(JSON.stringify(result))).toEqual(result);
            expect(at(at(result.attempts).steps).tokens.cache_read).toBe(10);
            expect(at(result.setups).swaps).toEqual(at(input.setups).swaps);
            expect(new EvalV2Report(result).details({ setup: 'next' })).toContain(
                'The example was not added.'
            );
        }
    }
    for (const status of ['graded', 'ungraded', 'broken', 'not_run'] as const) {
        const input = data(1);
        const row = attempt('case0', 'next', false);
        row.status = status;
        row.reason = status === 'graded' ? null : 'Not measured';
        if (status === 'not_run') {
            row.steps = [];
            row.tries = 0;
        }
        input.attempts = [row];
        at(input.cases).proving.status =
            status === 'graded'
                ? 'failed'
                : status === 'ungraded'
                  ? 'broken'
                  : 'not_run';
        const result = EvalV2Result.build(input);
        expect(validate(result)).toBe(true);
        expect(EvalV2Result.parse(JSON.stringify(result))).toEqual(result);
        expect('judge' in result).toBe(false);
    }
});

test('result options accept every manifest runtime, including remote runtimes', () => {
    for (const runtime of ['local', 'docker', 'e2b', 'daytona']) {
        const input = data(1);
        input.options.runtime = runtime;
        expect(EvalV2Result.build(input).options.runtime).toBe(runtime);
    }
});

test('open answers retain evidence as null, but a graded attempt cannot contain one', () => {
    const input = data(1);
    const row = attempt('case0', 'next', true);
    row.status = 'ungraded';
    row.reason = 'No conclusive judge answer';
    at(at(row.steps).answers).pass = null;
    at(at(row.steps).answers).evidence = ['The page did not load.'];
    at(row.steps).judge_records = ['records/judge.json'];
    at(row.steps).judge_transcripts = ['records/transcript.json'];
    at(row.steps).judge_tool_output = ['records/tools.json'];
    at(row.steps).judge_evidence = ['records/screen.png'];
    input.attempts = [row];
    const result = EvalV2Result.build(input);
    expect(at(at(at(result.attempts).steps).answers).pass).toBeNull();
    expect(new EvalV2Report(result).details({ case: 'case0' })).toContain(
        'builds: unclear'
    );
    row.status = 'graded';
    row.reason = null;
    expect(() => EvalV2Result.build(input)).toThrow('graded answers must be yes or no');
});

test('schema and reader reject malformed nested values at their location', () => {
    const validate = new Ajv2020({ strict: true }).compile(schema);
    const input = data(1);
    input.attempts = [attempt('case0', 'next', false)];
    const result = EvalV2Result.build(input);
    const step = at(at(result.attempts).steps);
    const answer = at(step.answers);
    const setup = at(result.setups);
    const entry = at(result.cases);
    const broken: unknown[] = [
        null,
        [],
        {},
        { ...result, spec: '2' },
        { ...result, started_at: 'yesterday' },
        { ...result, judge: null },
        { ...result, options: { ...result.options, max_cost: -0.1 } },
        { ...result, setups: [] },
        ...['digest', 'runner', 'runner_version', 'route', 'swaps'].map((key) => ({
            ...result,
            setups: [{ ...setup, [key]: null }],
        })),
        { ...result, setups: [{ ...setup, image: 'example/image:latest' }] },
        { ...result, setups: [{ ...setup, reference: '/home/person/package' }] },
        { ...result, setups: [{ ...setup, swaps: { instructions: '../private.md' } }] },
        {
            ...result,
            setups: [
                { ...setup, route: { ...setup.route, token: 'not-a-real-token' } },
            ],
        },
        { ...result, cases: [{ ...entry, starting_commit: 'abc1234' }] },
        {
            ...result,
            cases: [{ ...entry, proving: { status: 'unknown', reason: null } }],
        },
        {
            ...result,
            cases: [
                {
                    ...entry,
                    steps: [
                        {
                            prompt: 'Prompt',
                            checks: [{ id: 'x', optional: 'no', source: 'script' }],
                        },
                    ],
                },
            ],
        },
        { ...result, attempts: [{ ...at(result.attempts), steps: [] }] },
        ...[
            { ...step, time_ms: -1 },
            { ...step, agent: { ...step.agent, billing: 'free' } },
            { ...step, judge: { ...step.judge, cost: -1 } },
            { ...step, tokens: { ...step.tokens, cache_read: 0.5 } },
            { ...step, work: { key: 'C:\\private', omitted: [] } },
            { ...step, transcript: '/tmp/transcript' },
            { ...step, final_reply: '../reply' },
            { ...step, answers: [{ ...answer, pass: 'yes' }] },
            { ...step, answers: [{ ...answer, evidence: [42] }] },
            { ...step, answers: [{ ...answer, source: 'agent' }] },
            { ...step, answers: [{ ...answer, extra: 1 }] },
        ].map((invalid) => ({
            ...result,
            attempts: [{ ...at(result.attempts), steps: [invalid] }],
        })),
        { ...result, summary: { ...result.summary, extra: [] } },
        {
            ...result,
            summary: {
                ...result.summary,
                comparisons: [{ ...at(result.summary.comparisons), adjusted_p: 2 }],
            },
        },
    ];
    for (const value of broken) {
        expect(validate(value), JSON.stringify(value)).toBe(false);
        expect(() => EvalV2Result.parse(JSON.stringify(value))).toThrow();
    }
    expect(() => EvalV2Result.parse(JSON.stringify({ ...result, spec: 9 }))).toThrow(
        'update'
    );
    expect(() =>
        EvalV2Result.parse(
            JSON.stringify({ ...result, options: { ...result.options, trials: 'bad' } })
        )
    ).toThrow('$.options.trials');
});

test('reader checks references and stored arithmetic, without mutating its input', () => {
    const input = data(1);
    input.attempts = [attempt('case0', 'next', true)];
    at(at(input.attempts).steps).answers.push({
        id: 'reported',
        source: 'script',
        optional: false,
        pass: true,
        evidence: [],
    });
    const original = JSON.stringify(input);
    const result = EvalV2Result.build(input);
    expect(JSON.stringify(input)).toBe(original);
    for (const value of [
        { ...result, baseline: 'unknown' },
        { ...result, setups: [at(result.setups), at(result.setups)] },
        { ...result, attempts: [{ ...at(result.attempts), case: 'unknown' }] },
        { ...result, attempts: [at(result.attempts), at(result.attempts)] },
        { ...result, summary: { ...result.summary, cost: { total: 900, known: 900 } } },
    ])
        expect(() => EvalV2Result.parse(JSON.stringify(value))).toThrow(
            'EVAL_RESULT_INVALID'
        );
    expect(() => EvalV2Result.parse('{')).toThrow('$: invalid JSON');
});

test('counts gain percentages at twenty and case averages decide report order', () => {
    const input = data(2);
    const next = attempt('case0', 'next', true);
    at(next.steps).answers = Array.from({ length: 20 }, (_, index) => ({
        id: `check${index}`,
        source: 'script',
        pass: true,
        optional: false,
        evidence: [],
    }));
    const last = attempt('case0', 'last', false);
    at(last.steps).answers = at(next.steps).answers.map((answer) => ({
        ...answer,
        pass: false,
    }));
    at(at(last.steps).answers).pass = true;
    input.attempts = [
        next,
        last,
        ...Array.from({ length: 3 }, (_, index) =>
            attempt('case1', 'next', false, index + 1)
        ),
        ...Array.from({ length: 3 }, (_, index) =>
            attempt('case1', 'last', true, index + 1)
        ),
    ];
    const result = EvalV2Result.build(input);
    const report = new EvalV2Report(result).text();
    expect(report).toContain('20 of 23 (87%)');
    expect(report).not.toContain('1 of 4 (');
    expect(result.summary.setups.map((row) => row.score)).toEqual([0.5, 0.525]);
    expect(report).toContain('A score is the average over cases');
    expect(report.indexOf('Now failing')).toBeLessThan(report.indexOf('Fixed'));
    for (const line of report.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
});

test('a setup without passes and a run under a minute say so', () => {
    const input = data(1);
    const next = attempt('case0', 'next', false);
    at(next.steps).time_ms = 40000;
    input.attempts = [next, attempt('case0', 'last', true)];
    const report = new EvalV2Report(EvalV2Result.build(input)).text();
    expect(report).toMatch(/next +0 of 1 +0 of 1 +no passes +40 sec/);
    expect(report).toMatch(/last \(0\.1\.0\) +1 of 1 +1 of 1 +\$0\.10 +1 min/);
});

test('terminal escapes, bidi, tabs and newlines stay plain in both views', () => {
    const input = data(1);
    const next = attempt('case0', 'next', false);
    const reason =
        '\u001b]0;title\u0007\u001b[31mred\u001b[0m\r\n\tbad\u202e\u2066\u009b2J text';
    at(at(next.steps).answers).reason = reason;
    at(at(next.steps).answers).evidence = [reason];
    input.attempts = [next, attempt('case0', 'last', true)];
    const report = new EvalV2Report(EvalV2Result.build(input));
    for (const output of [report.text(), report.details({ case: 'case0' })]) {
        expect(output).toContain('red bad text');
        for (const character of output) {
            const code = character.codePointAt(0) ?? 0;
            expect(
                code === 10 ||
                    (code >= 32 &&
                        !(code >= 127 && code <= 159) &&
                        !(code >= 0x202a && code <= 0x202e) &&
                        !(code >= 0x2066 && code <= 0x2069))
            ).toBe(true);
        }
    }
});

test('full three-setup report pins check counts, regressions, fixes and unknown spend', () => {
    const input = data(1);
    at(input.cases).name = 'board';
    at(at(input.cases).steps).checks = [];
    input.setups.push({ ...at(input.setups), kind: 'plain', name: 'opus' });
    input.attempts = ['next', 'last', 'opus'].flatMap((setup) =>
        Array.from({ length: 3 }, (_, index) => {
            const row = attempt('board', setup, true, index + 1);
            const step = at(row.steps);
            step.time_ms = (setup === 'next' ? 14 : setup === 'last' ? 15 : 10) * 60000;
            step.answers = Array.from({ length: 8 }, (_, check) => ({
                id: check === 0 ? 'flashes' : `check${check}`,
                source: 'script',
                optional: false,
                pass:
                    check > 0 || setup === 'next' || index < (setup === 'last' ? 2 : 1),
                reason: 'The board did not flash.',
                evidence: [],
            }));
            if (setup === 'opus') step.agent.cost = null;
            return row;
        })
    );
    expect(new EvalV2Report(EvalV2Result.build(input)).text()).toBe(
        [
            'Winner: next (early)',
            'It passed the most attempts.',
            "Early, because 1 case can't rule out luck. That takes at least 7.",
            '',
            '              Score            Passed  Cost per pass  Median time',
            'next          24 of 24 (100%)  3 of 3  $0.10          14 min',
            'last (0.1.0)  23 of 24 (96%)   2 of 3  $0.15          15 min',
            'opus (plain)  22 of 24 (92%)   1 of 3  unknown        10 min',
            '',
            'Now failing',
            '  board / flashes: last 2 of 3, opus 1 of 3',
            '    The board did not flash.',
            'Fixed',
            '  board / flashes: last 2 of 3, next 3 of 3',
            '    The board did not flash.',
            '',
            'Spent unknown ($1.50 known): agents unknown ($0.60 known), judge $0.90',
        ].join('\n')
    );
});
