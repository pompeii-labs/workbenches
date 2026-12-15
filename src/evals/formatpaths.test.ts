import { expect, test } from 'bun:test';
import { YAML } from 'bun';
import {
    basicCase,
    firstRunner,
    judge,
    load,
    packageFiles,
    repository,
} from './format.fixture.js';

test('candidate manifests must exist, parse as YAML and satisfy the manifest reader', async () => {
    for (const source of [undefined, '[', 'spec: 1\nname: example']) {
        const files = packageFiles({
            spec: 2,
            setups: { next: { workbench: './candidates/one' } },
        });
        const file = 'package/evals/candidates/one/workbench.yml';
        if (source === undefined) delete files.entries[file];
        else files.entries[file] = source;
        await expect(load(files)).rejects.toMatchObject({
            code:
                source === undefined
                    ? 'EVAL_CONFIG_MISSING'
                    : source === '['
                      ? 'EVAL_YAML_INVALID'
                      : 'EVAL_CONFIG_INVALID',
            message: expect.stringContaining('workbench'),
        });
        await expect(load(files)).rejects.toThrow(
            source === undefined
                ? 'workbench.yml: file'
                : source === '['
                  ? 'workbench.yml: YAML'
                  : 'evals/candidates/one/workbench.yml: manifest'
        );
    }
});

test('swap paths enforce file and folder shapes, skill manifests and containment', async () => {
    for (const [swap, key] of [
        [{ instructions: 'variants/native' }, 'instructions'],
        [{ skills: ['variants/instructions.md'] }, 'skills[0]'],
        [{ skills: ['variants/native'] }, 'skills[0]'],
        [{ runner_config: 'variants/missing' }, 'runner_config'],
        [{ instructions: 'variants\\instructions.md' }, 'instructions'],
        [{ runner_config: '.' }, 'runner_config'],
        [{ runner_config: 'variants' }, 'runner_config'],
        [{ runner_config: 'cases/example' }, 'runner_config'],
        [{ runner_config: 'variants/../fixtures/empty' }, 'runner_config'],
    ]) {
        const files = packageFiles({
            spec: 2,
            setups: {
                next: { workbench: 'self', ...(typeof swap === 'object' ? swap : {}) },
            },
        });
        await expect(load(files)).rejects.toMatchObject({
            code: 'EVAL_PATH_INVALID',
            message: expect.stringContaining(`evals/eval.yml: setups.next.${key}`),
        });
    }
    const files = packageFiles({
        spec: 2,
        setups: {
            plain: { runner: firstRunner, model: 'p/m', runner_config: '../outside' },
        },
    });
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_PATH_INVALID',
        message: expect.stringContaining('evals/eval.yml: setups.plain.runner_config'),
    });
    files.entries['package/evals/eval.yml'] = YAML.stringify({
        spec: 2,
        setups: {
            next: {
                workbench: 'self',
                instructions: 'variants/native/../instructions.md',
                skills: ['./variants/skill/'],
            },
        },
    });
    expect((await load(files)).setups?.next).toMatchObject({
        instructions: 'variants/instructions.md',
        skills: ['variants/skill'],
    });
});

test('every declared layout root must be a folder and cases require metadata', async () => {
    for (const name of ['cases', 'fixtures', 'shared', 'variants', 'candidates']) {
        const files = packageFiles();
        files.entries[`package/evals/${name}`] = 'not a folder';
        await expect(load(files)).rejects.toMatchObject({
            code: 'EVAL_PATH_INVALID',
            message: expect.stringContaining(`evals/${name}: ${name}`),
        });
    }
    const files = packageFiles();
    files.entries['package/evals/cases/missing/.keep'] = '';
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_CONFIG_MISSING',
        message: expect.stringContaining('evals/cases/missing/case.yml: file'),
    });
    delete files.entries['package/evals/cases/missing/.keep'];
    files.entries['package/evals/cases/not-folder'] = '';
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_CASE_INVALID',
        message: expect.stringContaining('evals/cases/not-folder/case.yml: cases'),
    });
    delete files.entries['package/evals/cases/not-folder'];
    files.entries['package/evals/cases/.DS_Store'] = '';
    expect((await load(files)).cases.map((entry) => entry.name)).toEqual(['example']);
    delete files.entries['package/evals/cases/example/case.yml'];
    delete files.entries['package/evals/cases/example/first.patch'];
    await expect(load(files)).rejects.toMatchObject({
        code: 'EVAL_CASE_INVALID',
        message: expect.stringContaining('evals/eval.yml: cases'),
    });
});

test('all step refusal messages name the case, key and code', async () => {
    const entries: Array<[unknown, string, string]> = [
        [{ steps: [] }, 'steps', 'EVAL_CASE_INVALID'],
        [
            { steps: [{ prompt: 'Task', checks: [] }] },
            'steps[0].checks',
            'EVAL_CONFIG_INVALID',
        ],
        [
            {
                steps: [
                    {
                        prompt: 'Task',
                        checks: [
                            { run: 'test', id: 'same' },
                            { run: 'test', id: 'same' },
                        ],
                    },
                ],
            },
            'steps[0].checks[1].id',
            'EVAL_CONFIG_INVALID',
        ],
        [
            { steps: [{ ...basicCase, timeout: '0m' }] },
            'steps[0].timeout',
            'EVAL_CASE_INVALID',
        ],
        ...['prompt', 'checks', 'solution', 'mistake'].map(
            (key): [unknown, string, string] => [
                {
                    steps: [basicCase],
                    [key]:
                        key === 'prompt'
                            ? 'Task'
                            : key === 'checks'
                              ? []
                              : { patch: 'first.patch' },
                },
                key,
                'EVAL_CASE_INVALID',
            ]
        ),
    ];
    for (const [entry, key, code] of entries)
        await expect(load(packageFiles({ spec: 2 }, entry))).rejects.toMatchObject({
            code,
            message: expect.stringContaining(`evals/cases/example/case.yml: ${key}`),
        });
});

test('solution and mistake commits are strings and patches cannot escape the case', async () => {
    for (const key of ['solution', 'mistake']) {
        for (const answer of [
            { commit: 21832921 },
            { commit: 'ABCDEF0' },
            {},
            { commit: 'abcdef0', patch: 'first.patch' },
            { patch: '/outside' },
            { patch: '../other.patch' },
        ]) {
            const files = packageFiles(
                { spec: 2 },
                { ...basicCase, workspace: repository, [key]: answer }
            );
            await expect(load(files)).rejects.toMatchObject({
                code:
                    'patch' in answer && !('commit' in answer)
                        ? 'EVAL_PATH_INVALID'
                        : 'EVAL_CASE_INVALID',
                message: expect.stringContaining(
                    `evals/cases/example/case.yml: ${key}`
                ),
            });
        }
    }
});

test('team member swaps and explicit unique names are retained', async () => {
    const config = {
        spec: 2,
        judge,
        setups: {
            next: {
                workbench: 'self',
                team: [
                    {
                        name: 'one',
                        workbench: 'self',
                        model: 'p/m',
                        instructions: 'variants/instructions.md',
                        skills: [],
                        runner_config: 'variants/native',
                    },
                    {
                        name: 'two',
                        workbench: 'self@1.2.3',
                        skills: ['deferred-skill'],
                    },
                ],
            },
        },
    };
    expect((await load(packageFiles(config))).setups?.next).toEqual(config.setups.next);
    config.setups.next.team[1] = { name: 'one', workbench: 'self@1.2.3', skills: [] };
    await expect(load(packageFiles(config))).rejects.toMatchObject({
        code: 'EVAL_CONFIG_INVALID',
        message: expect.stringContaining('evals/eval.yml: setups.next.team[1].name'),
    });
});
