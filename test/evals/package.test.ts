import { expect, test } from 'bun:test';
import { WorkbenchManifestParser } from '@pompeii-labs/workbench/manifest';
import { prepareJudge, preparePlain } from '../../src/evals/core/package.js';
import { PiEvalConfiguration } from '../../src/runners/pi/evalconfiguration.js';

test('derives plain and judge packages from immutable bytes and an in-memory configuration policy', async () => {
    const manifest = new WorkbenchManifestParser().parse({
        spec: 1,
        name: 'example',
        version: '1.0.0',
        runner: 'pi',
        model: {
            id: 'custom/model',
            routes: [{ provider: 'custom', model: 'native' }],
        },
        instructions: 'expert.md',
        skills: [],
        tools: ['expert-tool'],
        runner_config: 'native',
        requirements: { cpu: 2 },
        runtimes: { docker: { image: 'example.invalid/expert:1.0.0' } },
    });
    const config = JSON.stringify({
        providers: {
            custom: {
                baseUrl: 'https://example.invalid',
                apiKey: 'PLACEHOLDER_KEY_NAME',
                models: [
                    {
                        id: 'native',
                        name: 'Native',
                        contextWindow: 10000,
                        maxTokens: 1000,
                    },
                    { id: 'other', name: 'Other' },
                ],
            },
        },
    });
    const source = {
        manifest,
        files: new Map([
            ['native/models.json', new TextEncoder().encode(config)],
            ['native/APPEND_SYSTEM.md', new TextEncoder().encode('Expertise')],
            ['expert.md', new TextEncoder().encode('Expertise')],
        ]),
    };
    const options = {
        model: 'custom/model',
        route: { provider: 'custom', model: 'native', connection: 'custom' },
        catalog: { version: 'fixture', models: {}, providers: {} },
        runtime: 'docker',
        configuration: (files: ConstructorParameters<typeof PiEvalConfiguration>[0]) =>
            new PiEvalConfiguration(files),
        packagedProviders: true,
    };
    const plain = await preparePlain(source, options);
    const judge = await prepareJudge(source, options);
    expect(plain.manifest.runtimes).toEqual({
        docker: { image: 'images.workbenches.dev/base/pi:1.0.0' },
    });
    expect(judge.manifest.runtimes).toEqual(manifest.runtimes);
    expect(plain.manifest.requirements).toEqual(manifest.requirements);
    expect(plain.manifest.tools).toEqual([]);
    expect([...plain.files.keys()]).toEqual([
        'instructions.md',
        'model-connection/models.json',
    ]);
    expect(
        new TextDecoder().decode(plain.files.get('model-connection/models.json'))
    ).not.toContain('other');
    expect(new TextDecoder().decode(source.files.get('native/models.json'))).toBe(
        config
    );
    expect(source.manifest.instructions).toBe('expert.md');
    expect(plain.connection).toBe(true);
    expect(plain.permissions).toBe(false);
});
