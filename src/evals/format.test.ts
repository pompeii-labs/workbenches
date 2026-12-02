import { afterEach, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import {
    chmod,
    cp,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { selectedRuntime } from '../workbench/runtimes.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalFormat } from './format.js';
import { EvalPackage } from './package.js';

const temporary: string[] = [];
afterEach(async () => {
    await Promise.all(
        temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

async function example() {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-format-'));
    temporary.push(root);
    const path = join(root, '.workbenches', 'example');
    await mkdir(path, { recursive: true });
    await cp(resolve('test/fixtures/evals/.workbenches/example'), path, {
        recursive: true,
    });
    return path;
}

test('loads both splits, shared fixtures, complete references, and a judge rubric', async () => {
    const value = await new EvalFormat().load(await example());
    expect(value?.spec).toBe(1);
    expect(value?.cases.map((entry) => entry.name)).toEqual([
        'add-greeting',
        'write-summary',
        'fix-total',
    ]);
    expect(value?.cases[1]?.rubric?.criteria[0]?.id).toBe('clarity');
    const platform = await new EvalFormat().load(
        resolve('test/fixtures/evals/.workbenches/platform')
    );
    expect(platform?.cases[0]?.compare?.image).toBe(
        'images.workbenches.dev/base/pi-bun:1.0.0'
    );
});

test('eval defaults and case overrides select matching base images and local images are refused', async () => {
    const root = await example();
    const manifest = join(root, 'workbench.yml');
    const source = await readFile(manifest, 'utf8');
    const evalPath = join(root, 'evals/eval.yml');
    await writeFile(
        evalPath,
        'spec: 1\njudge: { model: openai/gpt-5.6-terra }\ncompare: { image: images.workbenches.dev/base/pi:1.2.3 }\n'
    );
    await expect(new EvalFormat().load(root)).rejects.toMatchObject({
        code: 'EVAL_PLAIN_IMAGE_UNSUPPORTED',
    });
    await writeFile(
        manifest,
        source.replace('local: {}', 'docker: { image: example.invalid/expert:1.0.0 }')
    );
    await writeFile(
        join(root, 'evals/train/add-greeting/case.yml'),
        'fixture: empty\ncompare: { image: images.workbenches.dev/base/pi-bun:2.0.0 }\n'
    );
    const definition = await new EvalFormat().load(root);
    expect(definition?.compare === false ? undefined : definition?.compare?.image).toBe(
        'images.workbenches.dev/base/pi:1.2.3'
    );
    expect(definition?.cases[0]?.compare?.image).toBe(
        'images.workbenches.dev/base/pi-bun:2.0.0'
    );
    const packages = new EvalPackage(
        await Workbench.load(root, RunnerRegistry.standard())
    );
    try {
        await packages.freeze();
        expect(selectedRuntime(packages.arm('plain')).image).toBe(
            'images.workbenches.dev/base/pi:1.2.3'
        );
        expect(selectedRuntime(packages.arm('plain', definition?.cases[0])).image).toBe(
            'images.workbenches.dev/base/pi-bun:2.0.0'
        );
    } finally {
        await packages.cleanup();
    }
    await writeFile(
        evalPath,
        'spec: 1\njudge: { model: openai/gpt-5.6-terra }\ncompare: { image: images.workbenches.dev/base/opencode:1.0.0 }\n'
    );
    await expect(Workbench.load(root, RunnerRegistry.standard())).rejects.toMatchObject(
        { code: 'EVAL_PLAIN_IMAGE_UNSUPPORTED' }
    );
    await writeFile(
        evalPath,
        'spec: 1\njudge: { model: openai/gpt-5.6-terra }\ncompare: { image: example.invalid/custom:1.0.0 }\n'
    );
    await expect(new EvalFormat().load(root)).rejects.toMatchObject({
        code: 'EVAL_PLAIN_IMAGE_UNSUPPORTED',
    });
});

test('full and minimal eval forms and nested validation', async () => {
    const root = await example();
    const path = join(root, 'evals/eval.yml');
    await rm(join(root, 'evals/train/write-summary/judge.md'));
    await writeFile(path, 'spec: 1\n');
    expect(await new EvalFormat().load(root)).toMatchObject({ spec: 1 });
    await writeFile(
        path,
        'spec: 1\nrun: { trials: 3, parallel: 2, max_cost: 5, runtime: local, split: all }\ncompare: { models: [deepseek/deepseek-v4-pro, qwen/qwen3.8] }\njudge: { model: deepseek/deepseek-v4-pro }\n'
    );
    expect(await new EvalFormat().load(root)).toMatchObject({
        run: { trials: 3, parallel: 2, max_cost: 5, runtime: 'local', split: 'all' },
        compare: { models: ['deepseek/deepseek-v4-pro', 'qwen/qwen3.8'] },
    });
    await writeFile(path, 'spec: 1\ncompare: false\n');
    expect(await new EvalFormat().load(root)).toHaveProperty('compare', false);
    for (const body of [
        'spec: "1"',
        'eval: 1',
        'spec: 1\nextra: true',
        'spec: 1\nrun: { extra: true }',
        'spec: 1\ncompare: { extra: true }',
        'spec: 1\njudge: { model: p/m, extra: true }',
        'spec: 1\ncompare: { models: [] }',
        'spec: 1\ncompare: { models: [p/m, p/m] }',
        'spec: 1\ncompare: { models: [invalid] }',
        'spec: 1\nrun: { trials: 1.5 }',
        'spec: 1\nrun: { parallel: 0 }',
        'spec: 1\nrun: { max_cost: -1 }',
        'spec: 1\nrun: { split: other }',
    ]) {
        await writeFile(path, body);
        await expect(new EvalFormat().load(root), body).rejects.toThrow();
    }
});

const variants: Array<{
    code: string;
    change: (root: string) => Promise<unknown>;
}> = [
    {
        code: 'EVAL_PLAIN_IMAGE_UNSUPPORTED',
        change: (root) =>
            writeFile(
                join(root, 'evals/train/add-greeting/case.yml'),
                'compare: { image: images.workbenches.dev/base/pi:1.0.0 }\n'
            ),
    },
    {
        code: 'EVAL_CHECK_FILES_CONFLICT',
        change: (root) =>
            writeFile(
                join(
                    root,
                    'evals/train/add-greeting/check-files/expected-greeting.txt'
                ),
                'conflict'
            ),
    },
    {
        code: 'EVAL_CHECK_FILES_INVALID',
        change: (root) =>
            symlink(
                join(root, 'evals/check-files/expected-greeting.txt'),
                join(root, 'evals/train/add-greeting/check-files/link')
            ),
    },
    {
        code: 'EVAL_CONFIG_MISSING',
        change: (root) => rm(join(root, 'evals/eval.yml')),
    },
    {
        code: 'EVAL_VERSION_UNSUPPORTED',
        change: (root) => writeFile(join(root, 'evals/eval.yml'), 'spec: 2\n'),
    },
    {
        code: 'EVAL_PROMPT_MISSING',
        change: (root) => rm(join(root, 'evals/train/add-greeting/prompt.md')),
    },
    {
        code: 'EVAL_CHECK_MISSING',
        change: (root) => rm(join(root, 'evals/train/add-greeting/check')),
    },
    {
        code: 'EVAL_CHECK_NOT_EXECUTABLE',
        change: (root) => chmod(join(root, 'evals/train/add-greeting/check'), 0o644),
    },
    {
        code: 'EVAL_FIXTURE_CONFLICT',
        change: (root) => mkdir(join(root, 'evals/train/add-greeting/fixture')),
    },
    {
        code: 'EVAL_FIXTURE_UNKNOWN',
        change: (root) =>
            writeFile(
                join(root, 'evals/train/add-greeting/case.yml'),
                'fixture: missing\n'
            ),
    },
    {
        code: 'EVAL_JUDGE_INVALID',
        change: (root) =>
            writeFile(
                join(root, 'evals/train/write-summary/judge.md'),
                'Missing frontmatter'
            ),
    },
    {
        code: 'EVAL_JUDGE_MODEL_MISSING',
        change: (root) => writeFile(join(root, 'evals/eval.yml'), 'spec: 1\n'),
    },
    {
        code: 'EVAL_CASE_DUPLICATE',
        change: (root) =>
            cp(
                join(root, 'evals/train/add-greeting'),
                join(root, 'evals/holdout/add-greeting'),
                { recursive: true }
            ),
    },
    {
        code: 'EVAL_CASE_NAME_INVALID',
        change: (root) => mkdir(join(root, 'evals/train/Bad_Name')),
    },
];

for (const [index, variant] of variants.entries()) {
    test(`broken eval variant ${index + 1} fails with ${variant.code}`, async () => {
        const root = await example();
        await variant.change(root);
        await expect(new EvalFormat().load(root)).rejects.toMatchObject({
            code: variant.code,
        });
        const result = await new Promise<{ code: number; stderr: string }>((done) => {
            execFile(
                process.execPath,
                [resolve('src/cli.ts'), 'validate', root],
                {
                    cwd: root,
                    env: {
                        HOME: root,
                        WORKBENCH_HOME: join(root, 'cli-home'),
                        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
                        NO_COLOR: '1',
                    },
                },
                (error, _stdout, stderr) => done({ code: error ? 1 : 0, stderr })
            );
        });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(variant.code);
    });
}
