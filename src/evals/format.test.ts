import { expect, test } from 'bun:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { YAML } from 'bun';
import caseSchema from '../../schemas/eval/v2/case.schema.json' with { type: 'json' };
import evalSchema from '../../schemas/eval/v2/eval.schema.json' with { type: 'json' };
import {
    basicCase,
    firstRunner,
    judge,
    load,
    packageFiles,
    read,
    repository,
    secondRunner,
    thirdRunner,
} from './format.fixture.js';

const schemas = new Ajv2020();
const validateEval = schemas.compile(evalSchema);
const validateCase = schemas.compile(caseSchema);

test('spec 2 preserves omitted setups and returns typed case defaults', async () => {
    expect(validateEval({ spec: 2 })).toBe(true);
    expect(validateCase(basicCase)).toBe(true);
    const definition = await read(packageFiles());
    expect(definition).toEqual({
        spec: 2,
        directory: 'package/evals',
        trials: 3,
        parallel: 1,
        cases: [
            {
                name: 'example',
                directory: 'package/evals/cases/example',
                ...basicCase,
                timeoutMinutes: 30,
                checks: [{ run: 'bun test', optional: false }],
            },
        ],
    });
    expect(definition).not.toHaveProperty('setups');
});

const examples: Array<{
    setups?: Record<
        string,
        {
            workbench?: string;
            runner?: string;
            model?: string;
            team?: Array<{ workbench: string; name?: string }>;
        }
    >;
    baseline?: string;
    max_cost?: number;
    entry: {
        prompt?: string;
        checks?: Array<{
            run?: string;
            judge?: string;
            id?: string;
            optional?: boolean;
        }>;
        workspace?: { fixture: string } | typeof repository;
        solution?: { commit: string };
        timeout?: string;
        steps?: Array<typeof basicCase & { timeout?: string }>;
    };
}> = [
    {
        setups: {
            next: { workbench: 'example/core@1.2.3' },
            last: { workbench: 'example/core@1.2.2' },
            first: { runner: firstRunner, model: 'openai/first' },
            second: { runner: secondRunner, model: 'openai/second' },
        },
        entry: { ...basicCase, workspace: { fixture: 'empty' } },
    },
    {
        setups: { next: { workbench: 'self' }, last: { workbench: 'self@0.1.2' } },
        baseline: 'last',
        entry: {
            ...basicCase,
            workspace: repository,
            solution: { commit: 'e8b0d059' },
            checks: [{ run: 'bun $CASE/grade.ts' }, { id: 'works', judge: 'It works' }],
        },
    },
    {
        setups: {
            next: { workbench: 'self' },
            swapped: { workbench: 'self', model: 'openai/other' },
            first: { runner: firstRunner, model: 'openai/one' },
            second: { runner: secondRunner, model: 'openai/two' },
            third: { runner: thirdRunner, model: 'anthropic/three' },
        },
        entry: {
            ...basicCase,
            timeout: '2h',
            checks: [
                { run: 'bun test' },
                { id: 'title', judge: 'Good title', optional: true },
            ],
        },
    },
    {
        entry: {
            timeout: '45m',
            steps: [basicCase, { ...basicCase, timeout: '1h' }, basicCase],
        },
    },
    {
        setups: {
            next: { workbench: 'self' },
            other: { workbench: 'other/core' },
            first: { runner: firstRunner, model: 'openai/one' },
            second: { runner: secondRunner, model: 'openai/two' },
        },
        max_cost: 20,
        entry: {
            prompt: 'Do something',
            workspace: repository,
            checks: [{ id: 'works', judge: 'It works' }],
        },
    },
    {
        setups: {
            lead: {
                runner: firstRunner,
                model: 'openai/one',
                team: [
                    { workbench: 'example/reviewer' },
                    { workbench: 'example/builder' },
                ],
            },
        },
        entry: basicCase,
    },
    {
        setups: {
            one: { workbench: './candidates/one' },
            two: { workbench: './candidates/two' },
            three: { workbench: './candidates/three' },
        },
        entry: basicCase,
    },
];

for (const [index, example] of examples.entries()) {
    test(`spec 2 example ${index + 1} returns the declared setups, workspace, checks and steps`, async () => {
        const { entry, ...config } = example;
        expect(
            validateEval({ spec: 2, judge, ...config }),
            JSON.stringify(validateEval.errors)
        ).toBe(true);
        expect(validateCase(entry), JSON.stringify(validateCase.errors)).toBe(true);
        const definition = await load(
            packageFiles({ spec: 2, judge, ...config }, entry)
        );
        expect(definition.spec).toBe(2);
        expect<unknown>(definition.setups).toEqual(
            'setups' in example
                ? Object.fromEntries(
                      Object.entries(example.setups ?? {}).map(([name, setup]) => [
                          name,
                          setup.team
                              ? {
                                    ...setup,
                                    team: setup.team.map((member) => ({
                                        ...member,
                                        name: member.workbench.split('/').at(-1),
                                    })),
                                }
                              : setup,
                      ])
                  )
                : undefined
        );
        expect(definition.max_cost).toBe(
            'max_cost' in example ? example.max_cost : undefined
        );
        const actual = definition.cases[0];
        expect(actual?.workspace).toEqual(
            'workspace' in entry ? entry.workspace : undefined
        );
        expect(actual?.timeoutMinutes).toBe(
            'timeout' in entry ? (entry.timeout === '2h' ? 120 : 45) : 30
        );
        if (actual && 'steps' in actual) {
            expect(actual.steps.map((step) => step.timeoutMinutes)).toEqual([
                45, 60, 45,
            ]);
            expect(actual.steps.map((step) => step.prompt)).toEqual([
                'Do something',
                'Do something',
                'Do something',
            ]);
        } else if (actual && entry.checks && 'checks' in actual) {
            expect<unknown>(actual.checks).toEqual(
                entry.checks.map((check) => ({ optional: false, ...check }))
            );
            expect<unknown>(actual.prompt).toBe(entry.prompt);
        }
    });
}

test('all four Workbench swaps, empty skills, patches, image and semantic versions', async () => {
    const swaps = {
        workbench: 'self',
        model: 'openai/other',
        instructions: 'variants/instructions.md',
        skills: ['variants/skill'],
        runner_config: 'variants/native',
    };
    const files = packageFiles(
        {
            spec: 2,
            setups: {
                next: swaps,
                empty: { workbench: 'self', skills: [] },
                released: {
                    workbench: 'self@1.2.3-rc.1+build.2',
                    skills: ['remote-skill'],
                },
                plain: {
                    runner: firstRunner,
                    model: 'openai/one',
                    image: 'images.workbenches.dev/base/pi-bun:1.0.0',
                    runner_config: 'variants/native/config.json',
                },
            },
        },
        {
            ...basicCase,
            solution: { patch: 'first.patch' },
            mistake: { patch: 'first.patch' },
        }
    );
    expect(
        validateEval(YAML.parse(files.entries['package/evals/eval.yml'] ?? ''))
    ).toBe(true);
    expect(
        validateCase(
            YAML.parse(files.entries['package/evals/cases/example/case.yml'] ?? '')
        )
    ).toBe(true);
    const value = await load(files);
    expect(value.setups?.next).toEqual(swaps);
    expect(value.setups?.empty).toEqual({ workbench: 'self', skills: [] });
    expect(value.cases[0]).toMatchObject({
        solution: { patch: 'first.patch' },
        mistake: { patch: 'first.patch' },
    });
    files.entries['package/workbench.yml'] = (
        files.entries['package/workbench.yml'] ?? ''
    ).replace('skills: []', 'skills: [skills/local]');
    files.entries['package/skills/local/SKILL.md'] =
        '---\nname: local\ndescription: Example\n---\nExample';
    files.entries['package/evals/eval.yml'] = YAML.stringify({
        spec: 2,
        setups: { next: { workbench: 'self', skills: ['local'] } },
    });
    expect((await load(files)).setups?.next).toEqual({
        workbench: 'self',
        skills: ['local'],
    });
    const parsed: string[] = [];
    await load(files, (text) => {
        parsed.push(text);
        return YAML.parse(text);
    });
    expect(parsed).toContain('name: local\ndescription: Example');
});

const invalidConfigs: Array<[unknown, string, string?]> = [
    [{ basline: 'last' }, 'basline'],
    [{ extra: true }, 'extra'],
    [{ setups: [] }, 'setups'],
    [{ setups: {} }, 'setups'],
    [{ setups: { Bad: { workbench: 'self' } } }, 'setups.Bad'],
    [{ baseline: 'last' }, 'baseline'],
    [{ setups: { next: { workbench: 'self' } }, baseline: 'last' }, 'baseline'],
    ...[0, -1, 1.5, '3'].map((trials): [unknown, string] => [{ trials }, 'trials']),
    [{ parallel: 0 }, 'parallel'],
    [{ max_cost: -1 }, 'max_cost'],
    [{ max_cost: '.inf' }, 'max_cost'],
    [{ judge: {} }, 'judge.model'],
    [{ judge: { model: 'bad' } }, 'judge.model'],
    [{ judge: { model: 'p/m', extra: true } }, 'judge.extra'],
    ...[
        [{ model: 'p/m' }, 'runner'],
        [{ runner: 'unknown', model: 'p/m' }, 'runner'],
        [{ runner: firstRunner }, 'model'],
        [{ runner: firstRunner, model: 'bad' }, 'model'],
        [
            {
                runner: firstRunner,
                model: 'p/m',
                instructions: 'variants/instructions.md',
            },
            'instructions',
        ],
        [{ runner: firstRunner, model: 'p/m', skills: [] }, 'skills'],
        [{ workbench: 'self', runner: firstRunner }, 'runner'],
        [{ workbench: 'self', image: 'image' }, 'image'],
        [{ workbench: 'self', model: 'bad' }, 'model'],
        [{ workbench: 'self', extra: true }, 'extra'],
        ...[
            'self@1',
            'self@01.2.3',
            'self@1.2.3@1.2.3',
            'https://example.invalid/app',
            '../candidate',
            './candidates/Bad',
        ].map((workbench) => [{ workbench }, 'workbench']),
        [{ workbench: 'self', skills: 'one' }, 'skills'],
        [{ workbench: 'self', skills: ['missing'] }, 'skills[0]'],
        [{ workbench: './candidates/one', skills: ['missing'] }, 'skills[0]'],
        [{ workbench: 'self', team: [] }, 'team'],
        [
            { workbench: 'self', team: [{ workbench: 'example/core', team: [] }] },
            'team[0].team',
        ],
        [
            { workbench: 'self', team: [{ runner: firstRunner, model: 'p/m' }] },
            'team[0].runner',
        ],
        [
            {
                workbench: 'self',
                team: [{ workbench: 'example/core' }, { workbench: 'other/core' }],
            },
            'team[1].name',
        ],
        [
            { workbench: 'self', team: [{ workbench: 'self', name: 'Bad' }] },
            'team[0].name',
        ],
        [
            { workbench: 'self', team: [{ workbench: 'self', name: null }] },
            'team[0].name',
        ],
    ].map(([setup, key]): [unknown, string] => [
        { setups: { next: setup } },
        `setups.next.${key}`,
    ]),
    ...['instructions', 'runner_config', 'skills'].flatMap((key) =>
        ['../outside', '/outside', 'variants/missing', 'variants/../../outside'].map(
            (path): [unknown, string, string] => [
                {
                    setups: {
                        next: {
                            workbench: 'self',
                            [key]: key === 'skills' ? [path] : path,
                        },
                    },
                },
                `setups.next.${key}`,
                'EVAL_PATH_INVALID',
            ]
        )
    ),
    [
        {
            setups: {
                next: {
                    workbench: 'self',
                    instructions: 'variants/native/config.json',
                },
            },
        },
        'instructions',
    ],
    [
        {
            setups: {
                next: {
                    runner: firstRunner,
                    model: 'p/m',
                    image: 'custom/image:1.0.0',
                },
            },
        },
        'image',
        'EVAL_PLAIN_IMAGE_UNSUPPORTED',
    ],
    [
        {
            setups: {
                next: {
                    runner: firstRunner,
                    model: 'p/m',
                    image: 'images.workbenches.dev/base/opencode:1.0.0',
                },
            },
        },
        'image',
        'EVAL_PLAIN_IMAGE_UNSUPPORTED',
    ],
];

for (const [
    index,
    [config, key, code = 'EVAL_CONFIG_INVALID'],
] of invalidConfigs.entries()) {
    test(`spec 2 refuses eval field ${index + 1}: ${key}`, async () => {
        const extra = typeof config === 'object' && config !== null ? config : {};
        const serialized = JSON.stringify(extra);
        const requiresPackage =
            (key === 'baseline' && 'setups' in extra) ||
            (key === 'setups.next.runner' && serialized.includes('"unknown"')) ||
            key === 'setups.next.skills[0]' ||
            key === 'setups.next.team[1].name' ||
            (code === 'EVAL_PATH_INVALID' && !serialized.includes('"/outside"')) ||
            (key === 'image' && serialized.includes(`base/${secondRunner}:`));
        if (!requiresPackage)
            expect(validateEval({ spec: 2, ...extra }), key).toBe(false);
        await expect(load(packageFiles({ spec: 2, ...extra }))).rejects.toMatchObject({
            code,
            message: expect.stringContaining('evals/eval.yml'),
        });
        await expect(load(packageFiles({ spec: 2, ...extra }))).rejects.toThrow(key);
    });
}

const invalidCases: Array<[unknown, string, string?]> = [
    [{ prompt: '' }, 'prompt'],
    [{ prompt: 1 }, 'prompt'],
    [{ extra: true }, 'extra'],
    [{ timeout: '0m' }, 'timeout', 'EVAL_CASE_INVALID'],
    [{ timeout: '1.5h' }, 'timeout', 'EVAL_CASE_INVALID'],
    [{ timeout: 30 }, 'timeout', 'EVAL_CASE_INVALID'],
    [{ timeout: '1s' }, 'timeout', 'EVAL_CASE_INVALID'],
    [{ workspace: {} }, 'workspace.repository'],
    [
        { workspace: { fixture: 'empty', ...repository } },
        'workspace',
        'EVAL_CASE_INVALID',
    ],
    [
        { workspace: { fixture: 'missing' } },
        'workspace.fixture',
        'EVAL_FIXTURE_UNKNOWN',
    ],
    [{ workspace: { fixture: '../outside' } }, 'workspace.fixture'],
    [
        { workspace: { repository: 'https://example.invalid/app', commit: 'abcdef0' } },
        'workspace.repository',
        'EVAL_CASE_INVALID',
    ],
    ...[
        21832921,
        123456,
        Number.POSITIVE_INFINITY,
        'ABCDEF0',
        'abcdef',
        'g'.repeat(40),
    ].map((commit): [unknown, string, string] => [
        { workspace: { ...repository, commit } },
        'workspace.commit',
        'EVAL_CASE_INVALID',
    ]),
    [{ workspace: { ...repository, extra: true } }, 'workspace.extra'],
    [{ checks: [] }, 'checks'],
    [{ checks: [{ run: '' }] }, 'checks[0].run'],
    [{ checks: [{ run: 'test', judge: 'works', id: 'works' }] }, 'checks[0]'],
    [{ checks: [{}] }, 'checks[0]'],
    [{ checks: [{ judge: 'works' }] }, 'checks[0].id'],
    [{ checks: [{ judge: '', id: 'works' }] }, 'checks[0].judge'],
    [{ checks: [{ run: 'test', optional: false }] }, 'checks[0].optional'],
    [{ checks: [{ run: 'test', id: 'works', optional: 'yes' }] }, 'checks[0].optional'],
    [{ checks: [{ run: 'test', id: 'Bad' }] }, 'checks[0].id'],
    [
        {
            checks: [
                { run: 'test', id: 'works' },
                { run: 'test', id: 'works' },
            ],
        },
        'checks[1].id',
    ],
    [{ checks: [{ run: 'test', id: 'works', optional: true }] }, 'checks'],
    [{ checks: [{ run: 'test', extra: true }] }, 'checks[0].extra'],
    [{ solution: { commit: 'abcdef0' } }, 'solution.commit', 'EVAL_CASE_INVALID'],
    [{ mistake: { commit: 'abcdef0' } }, 'mistake.commit', 'EVAL_CASE_INVALID'],
    [{ solution: { patch: '../outside' } }, 'solution.patch', 'EVAL_PATH_INVALID'],
    [{ solution: { patch: 'missing.patch' } }, 'solution.patch', 'EVAL_PATH_INVALID'],
    [
        { solution: { patch: 'first.patch', commit: 'abcdef0' } },
        'solution',
        'EVAL_CASE_INVALID',
    ],
    [{ solution: { extra: true } }, 'solution.extra'],
    [{ steps: [] }, 'prompt', 'EVAL_CASE_INVALID'],
    [{ steps: [basicCase] }, 'prompt', 'EVAL_CASE_INVALID'],
];
for (const [
    index,
    [extra, key, code = 'EVAL_CONFIG_INVALID'],
] of invalidCases.entries()) {
    test(`spec 2 refuses case field ${index + 1}: ${key}`, async () => {
        const fields = typeof extra === 'object' && extra !== null ? extra : {};
        if (
            code !== 'EVAL_PATH_INVALID' &&
            code !== 'EVAL_FIXTURE_UNKNOWN' &&
            key !== 'checks[1].id'
        )
            expect(validateCase({ ...basicCase, ...fields }), key).toBe(false);
        const operation = () =>
            load(packageFiles({ spec: 2, judge }, { ...basicCase, ...fields }));
        await expect(operation()).rejects.toMatchObject({
            code,
            message: expect.stringContaining('evals/cases/example/case.yml'),
        });
        await expect(operation()).rejects.toThrow(key);
    });
}

test('step conflicts, step fields, required checks and duplicate ids are validated per step', async () => {
    for (const [entry, key] of [
        [{ steps: [] }, 'steps'],
        [{ steps: [{}] }, 'steps[0].prompt'],
        [{ steps: [{ ...basicCase, extra: true }] }, 'steps[0].extra'],
        [{ steps: [basicCase], solution: { patch: 'first.patch' } }, 'solution'],
        [{ steps: [basicCase], mistake: { patch: 'first.patch' } }, 'mistake'],
        [{ steps: [basicCase], checks: [] }, 'checks'],
        [{ steps: [{ ...basicCase, timeout: '0h' }] }, 'steps[0].timeout'],
    ]) {
        expect(validateCase(entry)).toBe(false);
        await expect(load(packageFiles({ spec: 2 }, entry))).rejects.toThrow(
            String(key)
        );
    }
    const value = await load(
        packageFiles(
            { spec: 2 },
            {
                steps: [1, 2, 3].map(() => ({
                    prompt: 'Step',
                    checks: [{ id: 'same', run: 'test' }],
                })),
            }
        )
    );
    expect(value.cases[0]).toHaveProperty('steps');
});

test('judge checks require an eval judge, including in steps', async () => {
    for (const entry of [
        { prompt: 'Task', checks: [{ id: 'works', judge: 'Works' }] },
        { steps: [{ prompt: 'Task', checks: [{ id: 'works', judge: 'Works' }] }] },
    ]) {
        await expect(load(packageFiles({ spec: 2 }, entry))).rejects.toMatchObject({
            code: 'EVAL_JUDGE_MODEL_MISSING',
            message: expect.stringContaining(
                'evals/cases/example/case.yml: checks.judge'
            ),
        });
    }
});

test('layout, missing metadata, invalid YAML and symlinks are refused', async () => {
    for (const folder of ['train', 'holdout', 'check-files']) {
        const files = packageFiles();
        files.entries[`package/evals/${folder}/.keep`] = '';
        await expect(load(files)).rejects.toMatchObject({
            code: 'EVAL_PATH_INVALID',
            message: expect.stringContaining(`evals/${folder}`),
        });
        await expect(load(files)).rejects.toThrow(
            folder === 'check-files' ? 'shared/' : 'cases/'
        );
    }
    for (const path of [
        'evals',
        'evals/eval.yml',
        'evals/cases',
        'evals/cases/example',
        'evals/cases/example/case.yml',
        'evals/shared/link',
        'evals/variants/native',
        'evals/fixtures/empty',
    ]) {
        const files = packageFiles();
        files.links.add(`package/${path}`);
        files.entries['package/evals/shared/link'] = '';
        await expect(read(files)).rejects.toMatchObject({
            code: 'EVAL_PATH_INVALID',
            message: expect.stringContaining(path),
        });
    }
    const files = packageFiles();
    delete files.entries['package/evals/cases/example/case.yml'];
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_CONFIG_MISSING',
        message: expect.stringContaining('case.yml'),
    });
    files.entries['package/evals/cases/example/case.yml'] = '[';
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_YAML_INVALID',
        message: expect.stringContaining('case.yml: YAML'),
    });
    files.entries['package/evals/cases/Bad/case.yml'] = YAML.stringify(basicCase);
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_CASE_NAME_INVALID',
        message: expect.stringContaining('evals/cases/Bad/case.yml: cases'),
    });
});

test('unknown versions name the number and upgrade action, misspellings suggest the nearest key', async () => {
    await expect(read(packageFiles({ spec: 99 }))).rejects.toMatchObject({
        code: 'EVAL_VERSION_UNSUPPORTED',
        message: expect.stringContaining(
            'evals/eval.yml: spec: 99 is not supported by this engine; use spec: 2 or upgrade wb'
        ),
    });
    await expect(read(packageFiles({ spec: '2' }))).rejects.toThrow(
        'spec: "2" is not supported by this engine; use spec: 2'
    );
    await expect(load(packageFiles({ spec: 2, basline: 'last' }))).rejects.toThrow(
        'basline: unknown key; use baseline'
    );
});

test('unquoted numeric and exponential YAML commits are not coerced', async () => {
    for (const commit of ['21832921', '0123456', '12e45678']) {
        const files = packageFiles();
        files.entries['package/evals/cases/example/case.yml'] =
            `prompt: Task\nworkspace: { repository: example/app, commit: ${commit} }\nchecks: [{ run: test }]`;
        await expect(load(files)).rejects.toThrow(
            'workspace.commit: quote the commit as text'
        );
        files.entries['package/evals/cases/example/case.yml'] =
            `prompt: Task\nworkspace: { repository: example/app, commit: "${commit}" }\nchecks: [{ run: test }]`;
        expect((await load(files)).cases[0]?.workspace).toEqual({
            repository: 'example/app',
            commit,
        });
    }
});
