import { expect, test } from 'bun:test';
import { MemoryRunnerFiles } from '../files/memory.js';
import { PiEvalConfiguration } from './evalconfiguration.js';

test('keeps only the selected native model connection and excludes prompts, tools and other models', async () => {
    const files = new MemoryRunnerFiles();
    await files.mkdir('/native', { recursive: true });
    await files.mkdir('/plain', { recursive: true });
    await files.writeFile(
        '/native/models.json',
        JSON.stringify({
            providers: {
                openai: {
                    baseUrl: 'https://example.invalid',
                    apiKey: 'FIXTURE_KEY_NAME',
                    models: [
                        {
                            id: 'custom-native',
                            name: 'Custom',
                            contextWindow: 1000,
                            maxTokens: 100,
                        },
                        { id: 'other' },
                    ],
                },
                other: { models: [{ id: 'unrelated' }] },
            },
        })
    );
    await files.writeFile('/native/APPEND_SYSTEM.md', 'Expert instructions');
    const path = await new PiEvalConfiguration(files).stage('/native', '/plain', {
        provider: 'openai',
        model: 'custom-native',
    });
    expect(path).toEqual({
        kind: 'configuration',
        path: '/plain/model-connection',
        connection: true,
        permissions: false,
    });
    const raw = new TextDecoder().decode(
        await files.readFile('/plain/model-connection/models.json')
    );
    expect(raw).toContain('custom-native');
    expect(raw).not.toContain('other');
    expect(
        await files.lstat('/plain/model-connection/APPEND_SYSTEM.md')
    ).toBeUndefined();
});
