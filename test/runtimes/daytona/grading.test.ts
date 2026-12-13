import { afterEach, expect, test } from 'bun:test';
import { EvalGrader } from '../../../src/evals/core/grader.js';
import { EvalRuntime } from '../../../src/evals/core/runtime.js';
import { RemoteGrading } from '../../../src/runtimes/remote/grading.js';
import { MemoryAssetSource } from '../../../src/runtimes/staging/memory/source.js';
import { MemoryTransfer } from '../../../src/runtimes/staging/memory/transfer.js';
import { TarArchive, type TarEntry } from '../../../src/runtimes/staging/tar.js';
import {
    cleanTemporaryDirectories,
    daytonaProvider,
    FakeClient,
    fixture,
    request,
    rules,
} from './fixture.js';

afterEach(cleanTemporaryDirectories);

const file = (name: string, content = 'finished'): TarEntry => ({
    name,
    type: 'file',
    content: new TextEncoder().encode(content),
    mode: 0o644,
});

test('workspace hand-off keeps ignored files and excludes agent Git metadata', () => {
    const entries = RemoteGrading.workspace(
        [
            file('.git/objects/agent'),
            file('.gitignore', 'ignored'),
            file('ignored'),
            file('source'),
            { ...file('link'), type: 'symlink', link: 'source' },
        ],
        1024
    );
    expect(entries.map((entry) => entry.name)).toEqual([
        '.gitignore',
        'ignored',
        'source',
        'link',
    ]);
});

test('workspace hand-off refuses escaping symlinks and linked parents', () => {
    const link: TarEntry = { ...file('link'), type: 'symlink', link: '../outside' };
    expect(() => RemoteGrading.workspace([link], 1024)).toThrow('symlink');
    expect(() =>
        RemoteGrading.workspace([{ ...link, link: 'inside' }, file('link/child')], 1024)
    ).toThrow('parent');
});

test('workspace hand-off refuses special files and oversized content', () => {
    const special = file('device');
    Object.defineProperty(special, 'type', { value: 'other' });
    expect(() => RemoteGrading.workspace([special], 1024)).toThrow('Unsupported');
    expect(() => RemoteGrading.workspace([file('large')], 1)).toThrow('limit');
});

test('fresh grading stages the baseline and package read-only and releases bundles', async () => {
    const client = new FakeClient();
    const workbench = {
        ...(await fixture()),
        packageDirectory: '/package',
        repositoryDirectory: '/attempt',
        manifestPath: '/package/workbench.yml',
        instructionsPath: '/package/instructions.md',
    };
    const baselineDirectory = '/baseline';
    const assets = new MemoryAssetSource()
        .file('/package/workbench.yml', 'fixture')
        .file('/package/instructions.md', 'Check the fixture.')
        .file('/baseline/HEAD', 'ref: refs/heads/main\n');
    const runtime = await daytonaProvider({
        client,
        assets,
        transfer: new MemoryTransfer(assets, rules),
    }).prepareGrading(request(workbench), {
        workspace: [file('ignored'), file('.git/agent')],
        baselineDirectory,
    });
    try {
        await runtime.preflight();
        expect(client.createOptions).toHaveLength(1);
        const uploaded = client.sandbox.uploads.get('/tmp/workbench-input-0.tar.gz');
        expect(uploaded).toBeDefined();
        expect(
            (await TarArchive.gunzip(uploaded ?? new Uint8Array()))
                .entries()
                .map((entry) => entry.name)
        ).toEqual(['ignored']);
        const commands = client.sandbox.runs.map((entry) => entry.command).join('\n');
        expect(commands).toContain("chmod -R a-w '/workbench'");
        expect(commands).toContain("chmod -R a-w '/runtime-assets/2'");
        expect(commands).not.toContain('commit -q');
        const adapter = new EvalRuntime(runtime);
        const staged = await adapter.stage?.(
            new Map([
                [
                    'check',
                    {
                        bytes: new TextEncoder().encode('#!/bin/sh\nexit 0'),
                        mode: 0o700,
                    },
                ],
            ])
        );
        expect(staged?.directory).toStartWith('/workspace/.git/');
        const archive = [...client.sandbox.uploads.entries()].find(([path]) =>
            path.includes('workbench-eval-bundle')
        );
        expect(
            (await TarArchive.gunzip(archive?.[1] ?? new Uint8Array())).entries()
        ).toMatchObject([{ name: 'check', type: 'file', mode: 0o700 }]);
        await staged?.release();
        await staged?.release();
        expect(
            client.sandbox.runs.filter(({ command }) =>
                command.includes(`rm -rf '${staged?.directory}'`)
            )
        ).toHaveLength(1);
        const held = await adapter.stage?.(new Map());
        await runtime.cleanup();
        expect(
            client.sandbox.runs.some(({ command }) =>
                command.includes(`rm -rf '${held?.directory}'`)
            )
        ).toBe(true);
        expect(client.deleted).toEqual(['sandbox-fixture']);
    } finally {
        await runtime.cleanup();
    }
});

test('captures finished workspace bytes without links that leave the workspace', async () => {
    const client = new FakeClient();
    const link = (name: string, target: string): TarEntry => ({
        ...file(name, ''),
        type: 'symlink',
        link: target,
    });
    client.sandbox.workspaceDownload = await TarArchive.pack([
        file('./ignored'),
        file('./.git/objects/agent'),
        link('./.git/hooks', '/outside'),
        link('./.venv/bin/python', '/usr/bin/python3'),
        link('./escaping', '../outside'),
    ]).gzip();
    const runtime = await daytonaProvider({ client }).prepare(request(await fixture()));
    try {
        await runtime.preflight();
        const omitted: string[] = [];
        expect(
            await runtime.captureWorkspace?.('', (path) => omitted.push(path))
        ).toEqual([file('ignored')]);
        expect(omitted).toEqual(['.venv/bin/python', 'escaping']);
        const commands = client.sandbox.runs.map(({ command }) => command);
        expect(commands.some((command) => command.includes('tar --exclude=.git'))).toBe(
            true
        );
        expect(
            commands.some((command) =>
                command.startsWith("rm -f '/tmp/workbench-eval-finished-")
            )
        ).toBe(true);
    } finally {
        await runtime.cleanup();
    }
});

test('remote check timeout remains a check infrastructure failure and releases the bundle', async () => {
    const client = new FakeClient();
    const runtime = await daytonaProvider({ client }).prepare(request(await fixture()));
    try {
        await runtime.preflight();
        client.sandbox.holdProcesses = true;
        const adapter = new EvalRuntime(runtime);
        const files = new MemoryAssetSource().file(
            '/check',
            '#!/bin/sh\nsleep 60\n',
            0o700
        );
        await expect(
            new EvalGrader(files, adapter).grade({
                name: 'timeout',
                split: 'train',
                directory: '/',
                check: '/check',
                prompt: 'Check the workspace.',
                timeoutMinutes: 5 / 60000,
            })
        ).rejects.toMatchObject({
            code: 'EVAL_CHECK_INFRA',
            message: 'EVAL_CHECK_INFRA: Check timed out',
        });
        expect(client.sandbox.killedProcesses).toBe(1);
        expect(
            client.sandbox.runs.some(({ command }) =>
                command.includes("rm -rf '/workspace/.git/workbench-eval-bundle-")
            )
        ).toBe(true);
    } finally {
        await runtime.cleanup();
    }
});
