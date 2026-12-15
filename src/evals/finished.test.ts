import { expect, test } from 'bun:test';
import {
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readlink,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceLinks } from '../runtimes/staging/links.js';
import { PortableWorkspace } from '../runtimes/staging/portable.js';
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

test('a local package linked by absolute paths stays importable, and a half installation is left for setup', async () => {
    // Bun installs a `file:` package as a folder of absolute links into the
    // container's workspace, which is mounted somewhere else on the host.
    const source = await mkdtemp(join(tmpdir(), 'workbench-eval-bun-links-'));
    const finished = new EvalFinishedWorkspace();
    const grading = new EvalWorkspace();
    try {
        await mkdir(join(source, 'shared/contracts/src'), { recursive: true });
        await writeFile(join(source, 'shared/contracts/src/index.ts'), 'export {}');
        const installed = join(source, 'apps/web/node_modules/contracts/src');
        await mkdir(installed, { recursive: true });
        await symlink(
            '/workspace/shared/contracts/src/index.ts',
            join(installed, 'index.ts')
        );
        const cache = join(source, 'apps/api/node_modules/cached');
        await mkdir(cache, { recursive: true });
        await writeFile(join(cache, 'kept.js'), 'cached');
        await symlink(
            '/root/.bun/install/cache/cached/index.js',
            join(cache, 'index.js')
        );
        await symlink('/workspace/../etc/hosts', join(source, 'hosts'));

        const directory = await finished.capture({
            captureWorkspace: (target, onOmitted) =>
                new PortableWorkspace().copy(source, target, onOmitted, '/workspace'),
        });
        const workspace = await grading.createFinished(undefined, directory);
        const index = join(workspace, 'apps/web/node_modules/contracts/src/index.ts');
        expect(await readlink(index)).toBe(
            '../../../../../shared/contracts/src/index.ts'
        );
        expect(await readFile(index, 'utf8')).toBe('export {}');
        expect(
            await lstat(join(workspace, 'apps/api/node_modules')).catch(() => null)
        ).toBeNull();
        expect(finished.omitted.sort()).toEqual(['apps/api/node_modules', 'hosts']);
    } finally {
        await Promise.all([
            finished.cleanup(),
            grading.cleanup(),
            rm(source, { recursive: true, force: true }),
        ]);
    }
});

test('only absolute links into the workspace are made relative', () => {
    expect(WorkspaceLinks.relink('a/b/link', '/workspace/x/y', '/workspace/')).toBe(
        '../../x/y'
    );
    expect(WorkspaceLinks.relink('link', '/workspace', '/workspace')).toBe('.');
    for (const link of ['/workspace/../etc', '/workspaces/x', 'relative/x'])
        expect(WorkspaceLinks.relink('link', link, '/workspace')).toBeUndefined();
    expect(WorkspaceLinks.installation('a/node_modules/b/node_modules/c')).toBe(
        'a/node_modules'
    );
    expect(WorkspaceLinks.installation('a/b')).toBeUndefined();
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
