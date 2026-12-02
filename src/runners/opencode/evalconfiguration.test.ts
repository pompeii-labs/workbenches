import { expect, test } from 'bun:test';
import { MemoryRunnerFiles } from '../files/memory.js';
import { OpenCodeEvalConfiguration } from './evalconfiguration.js';

test('isolates static provider definitions and permission rules without expertise', async () => {
    const files = new MemoryRunnerFiles();
    await files.mkdir('/plain', { recursive: true });
    const config = {
        provider: {
            custom: {
                npm: '@ai-sdk/openai-compatible',
                options: { baseURL: 'https://example.invalid' },
                models: {
                    native: { limit: { context: 1000, output: 100 } },
                    unrelated: {},
                },
            },
        },
        instructions: ['expert.md'],
        tools: { shell: false },
        mcp: { private: {} },
        permission: { edit: 'allow', private_tool: 'ask' },
        agent: { expert: { permission: { edit: 'deny' } } },
        plugin: ['expert-plugin'],
    };
    await files.writeFile('/config.json', JSON.stringify(config));
    const isolation = new OpenCodeEvalConfiguration(files);
    expect(
        await isolation.stage(
            '/config.json',
            '/plain',
            {
                provider: 'custom',
                model: 'native',
            },
            { permissions: true }
        )
    ).toEqual({
        kind: 'configuration',
        path: '/plain/model-connection.json',
        connection: true,
        permissions: true,
    });
    const raw = new TextDecoder().decode(
        await files.readFile('/plain/model-connection.json')
    );
    expect(JSON.parse(raw)).toEqual({
        provider: {
            custom: {
                ...config.provider.custom,
                models: { native: config.provider.custom.models.native },
            },
        },
        permission: config.permission,
    });
    await files.writeFile(
        '/config.json',
        JSON.stringify({
            permission: config.permission,
            plugin: config.plugin,
            agent: config.agent,
            mcp: config.mcp,
        })
    );
    expect(
        await isolation.stage(
            '/config.json',
            '/plain',
            { provider: 'builtin', model: 'native' },
            { permissions: true }
        )
    ).toEqual({
        kind: 'configuration',
        path: '/plain/model-connection.json',
        connection: false,
        permissions: true,
    });
    expect(
        JSON.parse(
            new TextDecoder().decode(
                await files.readFile('/plain/model-connection.json')
            )
        )
    ).toEqual({ permission: config.permission });
    expect(
        await isolation.stage('/config.json', '/plain', {
            provider: 'builtin',
            model: 'native',
        })
    ).toEqual({ kind: 'none' });
    await files.writeFile(
        '/config.json',
        JSON.stringify({
            ...config,
            provider: {
                custom: {
                    ...config.provider.custom,
                    options: { baseURL: '{file:server-url}' },
                },
            },
        })
    );
    expect(
        await isolation.stage('/config.json', '/plain', {
            provider: 'custom',
            model: 'native',
        })
    ).toEqual({ kind: 'unsupported' });
});
