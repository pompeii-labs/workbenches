import { expect, test } from 'bun:test';
import { lstat, readFile, readlink, stat } from 'node:fs/promises';
import type { TarEntry } from '../runtimes/staging/tar.js';
import { EvalFinishedWorkspace } from './finished.js';
import { EvalWorkspace } from './workspace.js';

test('dependency links survive hand-off and grading while author workspaces stay strict', async () => {
    const finished = new EvalFinishedWorkspace();
    const grading = new EvalWorkspace();
    const fixture = new EvalWorkspace();
    const reference = new EvalWorkspace();
    try {
        const directory = await finished.capture({
            async captureWorkspace(): Promise<TarEntry[]> {
                return [
                    {
                        name: 'node_modules/tool/bin.js',
                        type: 'file',
                        mode: 0o755,
                        content: new TextEncoder().encode('installed tool'),
                    },
                    {
                        name: 'node_modules/.bin/tool',
                        type: 'symlink',
                        mode: 0o777,
                        content: new Uint8Array(),
                        link: '../tool/bin.js',
                    },
                ];
            },
        });
        expect(await readlink(`${directory}/node_modules/.bin/tool`)).toBe(
            '../tool/bin.js'
        );
        const workspace = await grading.createFinished(undefined, directory);
        expect(
            (await lstat(`${workspace}/node_modules/.bin/tool`)).isSymbolicLink()
        ).toBe(true);
        expect(await readlink(`${workspace}/node_modules/.bin/tool`)).toBe(
            '../tool/bin.js'
        );
        expect(await readFile(`${workspace}/node_modules/.bin/tool`, 'utf8')).toBe(
            'installed tool'
        );
        await expect(fixture.create(directory)).rejects.toMatchObject({
            code: 'EVAL_FIXTURE_UNSAFE',
        });
        await expect(reference.create(undefined, directory)).rejects.toMatchObject({
            code: 'EVAL_FIXTURE_UNSAFE',
        });
    } finally {
        await Promise.all([
            finished.cleanup(),
            grading.cleanup(),
            fixture.cleanup(),
            reference.cleanup(),
        ]);
    }
});

test('absolute and escaping finished links fail with the link path', async () => {
    for (const link of ['/outside', '../../outside']) {
        const finished = new EvalFinishedWorkspace();
        try {
            await expect(
                finished.capture({
                    async captureWorkspace(): Promise<TarEntry[]> {
                        return [
                            {
                                name: 'nested/unsafe',
                                type: 'symlink',
                                mode: 0o777,
                                content: new Uint8Array(),
                                link,
                            },
                        ];
                    },
                })
            ).rejects.toThrow('nested/unsafe');
        } finally {
            await finished.cleanup();
        }
    }
});

test('restoring a remote hand-off never writes beneath a linked parent', async () => {
    const finished = new EvalFinishedWorkspace();
    try {
        await expect(
            finished.capture({
                async captureWorkspace(): Promise<TarEntry[]> {
                    return [
                        {
                            name: 'inside',
                            type: 'directory',
                            mode: 0o755,
                            content: new Uint8Array(),
                        },
                        {
                            name: 'linked',
                            type: 'symlink',
                            mode: 0o777,
                            content: new Uint8Array(),
                            link: 'inside',
                        },
                        {
                            name: 'linked/nested',
                            type: 'symlink',
                            mode: 0o777,
                            content: new Uint8Array(),
                            link: '../target',
                        },
                    ];
                },
            })
        ).rejects.toThrow('Unsafe workspace link parent: linked/nested');
    } finally {
        await finished.cleanup();
    }
});

test('host hand-offs preserve file bytes and executable bits and remove their temporary files', async () => {
    const finished = new EvalFinishedWorkspace();
    let directory: string | undefined;
    try {
        directory = await finished.capture({
            async captureWorkspace(): Promise<TarEntry[]> {
                return [
                    {
                        name: 'nested/run',
                        type: 'file',
                        mode: 0o755,
                        content: new Uint8Array([0, 1, 255]),
                    },
                    {
                        name: '.git/config',
                        type: 'file',
                        mode: 0o644,
                        content: new TextEncoder().encode('agent metadata'),
                    },
                ];
            },
        });
        expect(new Uint8Array(await readFile(`${directory}/nested/run`))).toEqual(
            new Uint8Array([0, 1, 255])
        );
        expect((await stat(`${directory}/nested/run`)).mode & 0o111).toBe(0o111);
        expect(await stat(`${directory}/.git`).catch(() => undefined)).toBeUndefined();
    } finally {
        await finished.cleanup();
    }
    if (!directory) throw new Error('Missing host hand-off');
    expect(await stat(directory).catch(() => undefined)).toBeUndefined();
});

test('a runtime without a hand-off capability is a check infrastructure failure', async () => {
    await expect(new EvalFinishedWorkspace().capture({})).rejects.toMatchObject({
        code: 'EVAL_CHECK_INFRA',
    });
});
