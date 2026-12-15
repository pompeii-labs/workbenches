import { expect, test } from 'bun:test';
import { YAML } from 'bun';
import { EvalPlain } from '../../src/evals/core/plain.js';
import { ActiveModelCatalog } from '../../src/models/index.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { encode, packageSource, packages } from './fixture.js';

for (const runner of ['pi', 'opencode', 'claude-code']) {
    test(`plain ${runner} strips all expertise and declares container permissions`, async () => {
        const builder = packages();
        const plain = new EvalPlain(
            builder,
            ActiveModelCatalog.current(),
            YAML.stringify
        );
        const setup = { runner, model: 'openai/gpt-5.6-terra' };
        const source = plain.source(setup, 'docker');
        const result = await plain.build(
            source,
            setup,
            RunnerRegistry.standard().resolve(runner),
            'docker',
            { provider: 'openai', model: 'gpt-5.6-terra', connection: 'openai' }
        );
        expect(result.manifest.runner).toBe(runner);
        expect(result.manifest.skills).toEqual([]);
        expect(result.manifest.tools).toEqual([]);
        expect(result.manifest.mcps).toEqual([]);
        expect(result.manifest.env).toEqual({});
        expect(result.manifest.requirements).toEqual({ gpu: false, memory_gb: 4 });
        expect(result.manifest.runtimes?.docker?.image).toBe(
            `images.workbenches.dev/base/${runner}:1.0.0`
        );
        expect(new TextDecoder().decode(result.files.get('instructions.md'))).toBe('');
        const text = [...result.files.values()]
            .map((bytes) => new TextDecoder().decode(bytes))
            .join('\n');
        for (const hidden of [
            'Expert instructions',
            'Review',
            'example.invalid/mcp',
            'EXAMPLE_SETTING',
            'hidden',
            'asset.txt',
        ])
            expect(text).not.toContain(hidden);
        if (runner === 'opencode') expect(text).toContain('"permission":"allow"');
        if (runner === 'claude-code') expect(text).toContain('"WebFetch"');
        if (runner !== 'pi')
            expect(() => plain.source(setup, 'local')).toThrow(
                'requires its own runner_config'
            );
    });
}

test('same runner keeps only isolated connectivity and permission rules', async () => {
    const source = packageSource('opencode');
    source.manifest.runner_config = 'native.json';
    const files = new Map(source.files);
    files.set(
        'native.json',
        encode(
            JSON.stringify({
                permission: { '*': 'ask', read: 'allow' },
                instructions: ['expert.md'],
                mcp: { expert: {} },
            })
        )
    );
    source.files = files;
    const builder = packages(source);
    const plain = new EvalPlain(builder, ActiveModelCatalog.current(), YAML.stringify);
    const setup = { runner: 'opencode', model: source.manifest.model.id };
    const result = await plain.build(
        plain.source(setup, 'local'),
        setup,
        RunnerRegistry.standard().resolve('opencode'),
        'local',
        { provider: 'openai', model: 'gpt-5.6-terra', connection: 'openai' }
    );
    const config = new TextDecoder().decode(
        result.files.get(result.manifest.runner_config ?? '')
    );
    expect(config).toContain('"*":"ask"');
    expect(config).not.toContain('expert');
    expect(config).not.toContain('mcp');
});

for (const { runner, path, own, expected } of [
    {
        runner: 'opencode',
        path: 'variants/high.json',
        own: { agent: { build: { reasoningEffort: 'high' } } },
        expected: {
            agent: { build: { reasoningEffort: 'high' } },
            permission: 'allow',
        },
    },
    {
        runner: 'opencode',
        path: 'variants/high/opencode.json',
        own: { agent: { build: { reasoningEffort: 'high' } } },
        expected: {
            agent: { build: { reasoningEffort: 'high' } },
            permission: 'allow',
        },
    },
    {
        runner: 'opencode',
        path: 'variants/strict.json',
        own: { permission: { bash: 'deny' } },
        expected: { permission: { bash: 'deny' } },
    },
    {
        runner: 'claude-code',
        path: 'variants/turns.json',
        own: { max_turns: 5 },
        expected: {
            max_turns: 5,
            permissions: {
                allow: expect.arrayContaining(['Bash', 'Edit', 'WebFetch', 'Write']),
                deny: [],
            },
        },
    },
    {
        runner: 'claude-code',
        path: 'variants/strict.json',
        own: { permissions: { allow: ['Read'] } },
        expected: { permissions: { allow: ['Read'] } },
    },
]) {
    test(`a container setup keeps its whole ${runner} configuration: ${path}`, async () => {
        const source = packageSource('opencode');
        source.files = new Map([
            ...source.files,
            [`evals/${path}`, encode(JSON.stringify(own))],
        ]);
        const plain = new EvalPlain(
            packages(source),
            ActiveModelCatalog.current(),
            YAML.stringify
        );
        const folder = path.endsWith('/opencode.json');
        const setup = {
            runner,
            model: source.manifest.model.id,
            runner_config: folder ? 'variants/high' : path,
        };
        const result = await plain.build(
            plain.source(setup, 'docker'),
            setup,
            RunnerRegistry.standard().resolve(runner),
            'docker',
            { provider: 'openai', model: 'gpt-5.6-terra', connection: 'openai' }
        );
        const config = `${result.manifest.runner_config}${folder ? '/opencode.json' : ''}`;
        expect(JSON.parse(new TextDecoder().decode(result.files.get(config)))).toEqual(
            expected
        );
        expect(result.files.has('asset.txt')).toBe(false);
        expect(result.files.has('skills/review/SKILL.md')).toBe(false);
    });
}

for (const runner of ['opencode', 'claude-code']) {
    test(`another local runner ${runner} requires its own configuration and keeps its rules`, async () => {
        const source = packageSource();
        const files = new Map(source.files);
        files.set(
            'evals/variants/own.json',
            encode(
                JSON.stringify(
                    runner === 'opencode'
                        ? { permission: { '*': 'ask' } }
                        : { permissions: { allow: ['Read'], deny: ['Bash'] } }
                )
            )
        );
        source.files = files;
        const plain = new EvalPlain(
            packages(source),
            ActiveModelCatalog.current(),
            YAML.stringify
        );
        const setup = {
            runner,
            model: source.manifest.model.id,
            runner_config: 'variants/own.json',
        };
        const result = await plain.build(
            plain.source(setup, 'local'),
            setup,
            RunnerRegistry.standard().resolve(runner),
            'local',
            { provider: 'openai', model: 'gpt-5.6-terra', connection: 'openai' }
        );
        const config = new TextDecoder().decode(
            result.files.get(result.manifest.runner_config ?? '')
        );
        expect(config).not.toContain('WebFetch');
        expect(config).not.toContain('"permission":"allow"');
        expect(config).toContain(
            runner === 'opencode' ? '"*":"ask"' : '"deny":["Bash"]'
        );
    });
}

test('a judge with its own image keeps the machine class it runs on', () => {
    const source = packageSource('opencode');
    source.manifest.runtimes = {
        daytona: { class: 'linux', image: 'example/app:1.0.0' },
    };
    const plain = new EvalPlain(
        packages(source),
        ActiveModelCatalog.current(),
        YAML.stringify
    );
    const image = 'images.workbenches.dev/base/pi:1.0.0';
    for (const judge of [false, true]) {
        const built = plain.source(
            { runner: 'pi', model: 'openai/gpt-5.6-terra', image },
            'daytona',
            judge
        );
        expect(built.manifest.runtimes?.daytona).toEqual({ class: 'linux', image });
    }
});
