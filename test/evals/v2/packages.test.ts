import { expect, test } from 'bun:test';
import { YAML } from 'bun';
import { EvalLeakLint } from '../../../src/evals/core/leaks.js';
import { EvalV2Packages } from '../../../src/evals/core/v2/packages.js';
import { WorkbenchManifestParser } from '../../../src/workbench/manifest.js';

const encode = (text: string) => new TextEncoder().encode(text);
const manifest = new WorkbenchManifestParser().parse({
    spec: 1,
    name: 'example',
    version: '1.0.0',
    runner: 'pi',
    model: { id: 'openai/gpt-5.6-terra' },
    instructions: 'instructions.md',
    skills: ['skills/review'],
    runtimes: { local: {} },
});
const files = new Map([
    ['workbench.yml', encode(YAML.stringify(manifest))],
    ['instructions.md', encode('Original instructions')],
    [
        'skills/review/SKILL.md',
        encode('---\nname: review\ndescription: Review\n---\nReview'),
    ],
    ['asset.txt', encode('Keep these bytes')],
    ['evals/cases/example/case.yml', encode('hidden')],
    ['evals/shared/.hidden', encode('hidden')],
    ['evals/candidates/other/workbench.yml', encode('hidden')],
    ['evals/variants/instructions.md', encode('Alternative instructions')],
    ['evals/variants/config/models.json', encode('{}')],
    [
        'evals/variants/check/SKILL.md',
        encode('---\nname: check\ndescription: Check\n---\nCheck'),
    ],
]);

for (const swaps of [
    { model: 'openai/gpt-5.5' },
    { instructions: 'variants/instructions.md' },
    { skills: ['review', 'variants/check'] },
    { runner_config: 'variants/config' },
    {
        model: 'openai/gpt-5.5',
        instructions: 'variants/instructions.md',
        skills: ['review', 'variants/check'],
        runner_config: 'variants/config',
    },
]) {
    test(`swaps preserve every unrelated source file: ${Object.keys(swaps).join(', ')}`, () => {
        const builder = new EvalV2Packages(
            { manifest, files },
            YAML.stringify,
            YAML.parse
        );
        const result = builder.swap(builder.self, swaps);
        for (const [path, bytes] of files)
            if (path !== 'workbench.yml' && !path.startsWith('evals/'))
                expect(result.files.get(path)).toEqual(bytes);
        expect([...result.files.keys()].some((path) => path.startsWith('evals/'))).toBe(
            false
        );
        expect(result.manifest.model.id).toBe(swaps.model ?? manifest.model.id);
        expect(result.manifest.skills.length).toBe(swaps.skills?.length ?? 1);
        const expected = structuredClone(manifest);
        if (swaps.model) expected.model = { ...expected.model, id: swaps.model };
        if (swaps.instructions) expected.instructions = `setup/${swaps.instructions}`;
        if (swaps.runner_config)
            expected.runner_config = `setup/${swaps.runner_config}`;
        if (swaps.skills) expected.skills = ['skills/review', 'setup/variants/check'];
        expect(result.manifest).toEqual(expected);
        expect([...result.files.keys()].filter((path) => !files.has(path))).toEqual([
            ...(swaps.instructions ? ['setup/variants/instructions.md'] : []),
            ...(swaps.runner_config ? ['setup/variants/config/models.json'] : []),
            ...(swaps.skills ? ['setup/variants/check/SKILL.md'] : []),
        ]);
        expect(files.get('instructions.md')).toEqual(encode('Original instructions'));
    });
}

test('self freezes bytes and rejects missing skills and name clashes', () => {
    const source = new Map(files);
    const builder = new EvalV2Packages(
        { manifest, files: source },
        YAML.stringify,
        YAML.parse
    );
    source.set('instructions.md', encode('Changed later'));
    expect(builder.self.files.get('instructions.md')).toEqual(
        encode('Original instructions')
    );
    expect(() => builder.swap(builder.self, { skills: ['missing'] })).toThrow(
        'missing'
    );
    const other = new Map(files);
    other.set(
        'evals/variants/review/SKILL.md',
        files.get('skills/review/SKILL.md') ?? encode('')
    );
    const clash = new EvalV2Packages(
        { manifest, files: other },
        YAML.stringify,
        YAML.parse
    );
    expect(() =>
        clash.swap(clash.self, { skills: ['review', 'variants/review'] })
    ).toThrow('Duplicate skill name');
});

test('only the root evals folder is private, never a folder of that name in a skill', () => {
    const nested = 'skills/review/evals/example.md';
    const builder = new EvalV2Packages(
        { manifest, files: new Map([...files, [nested, encode('Skill content')]]) },
        YAML.stringify,
        YAML.parse
    );
    expect(builder.self.files.get(nested)).toEqual(encode('Skill content'));
    expect(() => EvalLeakLint.checkPackage(builder.self, [])).not.toThrow();
});

test('a swap cannot bring in the evals of a candidate', () => {
    const builder = new EvalV2Packages(
        {
            manifest,
            files: new Map([
                ...files,
                ['evals/candidates/other/evals/shared/answer.txt', encode('hidden')],
            ]),
        },
        YAML.stringify,
        YAML.parse
    );
    expect(() =>
        builder.swap(builder.self, { runner_config: 'candidates/other' })
    ).toThrow("contains a candidate's evals");
});

test('named skills keep ordinary relative manifest paths unchanged', () => {
    const source = { ...manifest, skills: ['./skills/review/'] };
    const builder = new EvalV2Packages(
        { manifest: source, files },
        YAML.stringify,
        YAML.parse
    );
    expect(builder.swap(builder.self, { skills: ['review'] }).manifest.skills).toEqual([
        './skills/review/',
    ]);
    expect(builder.swap(builder.self, { skills: [] }).manifest.skills).toEqual([]);
});
