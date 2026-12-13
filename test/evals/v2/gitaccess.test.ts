import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalV2GitAccess } from '../../../src/evals/v2/gitaccess.js';
import { EvalV2Repository } from '../../../src/evals/v2/repository.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';

test('uses a noninteractive host Git helper without exposing it to agent environment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-access-test-'));
    try {
        await writeFile(
            join(root, 'git'),
            `#!/bin/sh
test "$GIT_TERMINAL_PROMPT" = 0 || exit 1
test "$GIT_ASKPASS" = /bin/false || exit 1
test "$SSH_ASKPASS" = /bin/false || exit 1
printf called >> "$HOME/calls"
printf 'username=example\\npassword=fixture-placeholder-not-a-token\\n'
`,
            { mode: 0o755 }
        );
        const access = new EvalV2GitAccess({ HOME: root, PATH: root });
        expect(await access.token()).toBe('fixture-placeholder-not-a-token');
        expect(await access.token()).toBe('fixture-placeholder-not-a-token');
        expect(await readFile(join(root, 'calls'), 'utf8')).toBe('called');
        const withheld = new EvalV2GitAccess({ HOME: root, PATH: root, GH_TOKEN: '' });
        expect(await withheld.token()).toBeUndefined();
        expect(await readFile(join(root, 'calls'), 'utf8')).toBe('called');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const status of [404, 422]) {
    test(`unavailable or ambiguous GitHub commits fail with repository and commit (${status})`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-access-test-'));
        const staging = new EvalV2Staging();
        const request = spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response('{}', { status })
        );
        try {
            const repository = new EvalV2Repository(staging, {
                HOME: root,
                PATH: root,
                GH_TOKEN: '',
            });
            await expect(repository.resolve('example/app', 'abcdef0')).rejects.toThrow(
                /example\/app commit abcdef0/
            );
            expect(request.mock.calls[0]?.[0]).toBe(
                'https://api.github.com/repos/example/app/commits/abcdef0'
            );
        } finally {
            request.mockRestore();
            await staging.cleanup();
            await rm(root, { recursive: true, force: true });
        }
    });
}
