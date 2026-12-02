import { expect, test } from 'bun:test';
import { MemoryRunnerFiles } from '../files/memory.js';
import { ClaudeCodeEvalConfiguration } from './evalconfiguration.js';

test('Claude Code eval configuration carries only verbatim allow and deny rules', async () => {
    const files = new MemoryRunnerFiles();
    await files.mkdir('/plain');
    const permissions = {
        allow: ['Write', 'mcp__private__tool'],
        deny: ['Bash(rm:*)'],
    };
    await files.writeFile(
        '/config.json',
        JSON.stringify({
            permissions: { ...permissions, defaultMode: 'bypassPermissions' },
            max_turns: 3,
            mcpServers: { private: {} },
        })
    );
    const adapter = new ClaudeCodeEvalConfiguration(files);
    const result = await adapter.stage(
        '/config.json',
        '/plain',
        { provider: 'anthropic', model: 'example' },
        { permissions: true }
    );
    expect(result).toEqual({
        kind: 'configuration',
        path: '/plain/permissions.json',
        connection: false,
        permissions: true,
    });
    expect(
        JSON.parse(
            new TextDecoder().decode(await files.readFile('/plain/permissions.json'))
        )
    ).toEqual({ permissions });
    expect(
        await adapter.stage('/config.json', '/plain', {
            provider: 'anthropic',
            model: 'example',
        })
    ).toEqual({ kind: 'none' });
    await files.writeFile('/config.json', JSON.stringify({ max_turns: 3 }));
    expect(
        await adapter.stage(
            '/config.json',
            '/plain',
            { provider: 'anthropic', model: 'example' },
            { permissions: true }
        )
    ).toEqual({ kind: 'none' });
});
