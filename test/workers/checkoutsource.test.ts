import { expect, test } from 'bun:test';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkerCheckout } from '../../src/workers/checkout.js';
import { CheckoutGit } from './checkoutgit.js';
import { bareRepository } from './fixture.js';
import { PartFixture } from './partfixture.js';

test('seed fetching uses its read-only credential for exactly one fetch and reads unfiltered blobs', async () => {
    const f = await PartFixture.create();
    const remote = await bareRepository({
        '.gitattributes': 'notes.txt text eol=crlf\n',
    });
    try {
        const directory = join(f.cli.root, 'fetch');
        await mkdir(directory);
        const recorder = new CheckoutGit(f.cli.root);
        await recorder.install(remote.url, remote.url);
        const tree = await new WorkerCheckout(remote.api).snapshot(
            {
                url: remote.url,
                ref: remote.commit,
                credential: 'placeholder-fetch-credential',
            },
            directory,
            recorder.environment({
                PATH: process.env.PATH,
                HOME: f.cli.root,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
            })
        );
        const calls = await recorder.calls();
        expect(calls.filter((call) => call.args.includes('fetch'))).toHaveLength(1);
        for (const call of calls) {
            expect(call.args.join(' ')).not.toContain('placeholder-fetch-credential');
            if (!call.args.includes('fetch'))
                expect(call.config).not.toHaveProperty('GIT_CONFIG_COUNT');
        }
        expect(new TextDecoder().decode(tree.files.get('notes.txt')?.bytes)).toBe(
            'first\n'
        );
        expect(await readdir(directory)).toEqual([]);
    } finally {
        await remote.cleanup();
        await f.clean();
    }
});
