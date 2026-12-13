import { expect, test } from 'bun:test';
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import tar from 'tar-stream';
import { EvalFolder } from '../../../src/evals/folder.js';
import { EvalV2Archive } from '../../../src/evals/v2/archive.js';
import { TarArchive } from '../../../src/runtimes/staging/tar.js';

test('archive restores executable files, links, build output and returned files but omits dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const workspace = join(root, 'workspace');
        const output = join(root, 'output');
        for (const path of [
            workspace,
            output,
            ...['node_modules', '__pycache__', 'env', 'dist', '.next', '.git'].map(
                (name) => join(workspace, name)
            ),
        ])
            await mkdir(path, { recursive: true });
        await writeFile(join(workspace, 'start'), 'executable\n');
        await chmod(join(workspace, 'start'), 0o755);
        await symlink('start', join(workspace, 'link'));
        for (const name of [
            'node_modules/a',
            '__pycache__/a',
            'env/pyvenv.cfg',
            'dist/a',
            '.next/a',
            '.git/config',
        ])
            await writeFile(join(workspace, name), name);
        await writeFile(join(output, 'answer.txt'), 'returned');
        const archive = new EvalV2Archive(join(root, 'archives'));
        const record = await archive.write('step1', workspace, output);
        expect(record.kept).toBe(true);
        expect(record.omitted.sort()).toEqual([
            'work/__pycache__',
            'work/env',
            'work/node_modules',
        ]);
        if (!record.path) throw new Error('Archive not kept');
        expect((await lstat(record.path)).mode & 0o777).toBe(0o600);
        expect((await lstat(join(root, 'archives'))).mode & 0o777).toBe(0o700);
        const target = join(root, 'restored');
        await archive.unpack(record.path, target);
        expect(await readFile(join(target, 'workspace/start'), 'utf8')).toBe(
            'executable\n'
        );
        expect((await lstat(join(target, 'workspace/start'))).mode & 0o111).toBe(0o111);
        expect(await readlink(join(target, 'workspace/link'))).toBe('start');
        expect(await readFile(join(target, 'workspace/.next/a'), 'utf8')).toBe(
            '.next/a'
        );
        expect(await readFile(join(target, 'workspace/dist/a'), 'utf8')).toBe('dist/a');
        expect(await readFile(join(target, 'output/answer.txt'), 'utf8')).toBe(
            'returned'
        );
        expect(await readdir(join(target, 'workspace'))).not.toContain('node_modules');
        expect(await readdir(join(target, 'workspace'))).not.toContain('.git');
        const dropped = await new EvalV2Archive(join(root, 'small'), 1).write(
            'step1',
            workspace,
            output
        );
        expect(dropped).toMatchObject({ kept: false });
        expect(dropped.bytes).toBeGreaterThan(1);
        expect(await readdir(join(root, 'small'))).toEqual([]);
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive refuses indirectly escaping links and removes partial restoration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const headers = [
            { path: 'work/a', type: 'link', size: 0, mode: 0o777, link: '.' },
            {
                path: 'work/b',
                type: 'link',
                size: 0,
                mode: 0o777,
                link: 'a/../outside',
            },
        ];
        const path = join(root, 'bad.gz');
        await writeFile(
            path,
            gzipSync(
                TarArchive.pack(
                    headers.map((header) => ({
                        name: header.path,
                        type: 'symlink',
                        mode: header.mode,
                        content: new Uint8Array(),
                        link: header.link,
                    }))
                ).bytes
            )
        );
        await expect(
            new EvalV2Archive(root).unpack(path, join(root, 'target'))
        ).rejects.toThrow('Link leaves tree');
        expect(await readdir(root)).toEqual(['bad.gz']);
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive read failures retain their cause and remove the target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        await expect(
            new EvalV2Archive(root).unpack(
                join(root, 'missing.gz'),
                join(root, 'target')
            )
        ).rejects.toThrow('ENOENT');
        expect(await readdir(root)).toEqual([]);
    } finally {
        await new EvalFolder(root).remove();
    }
});

for (const header of [
    { path: '../outside', type: 'file', size: 0, mode: 0o644 },
    { path: '/outside', type: 'file', size: 0, mode: 0o644 },
    { path: 'work/..\\outside', type: 'file', size: 0, mode: 0o644 },
    {
        path: 'work/link',
        type: 'link',
        size: 0,
        mode: 0o777,
        link: '../../outside',
    },
]) {
    test(`archive refuses hostile ${JSON.stringify(header)}`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
        try {
            const path = join(root, 'bad.gz');
            await writeFile(
                path,
                gzipSync(
                    TarArchive.pack([
                        {
                            name: header.path,
                            type: header.type === 'link' ? 'symlink' : 'file',
                            mode: header.mode,
                            content: new Uint8Array(),
                            ...('link' in header ? { link: header.link } : {}),
                        },
                    ]).bytes
                )
            );
            await expect(
                new EvalV2Archive(root).unpack(path, join(root, 'target'))
            ).rejects.toThrow();
            expect(await readdir(root)).toEqual(['bad.gz']);
        } finally {
            await new EvalFolder(root).remove();
        }
    });
}

test('archive uses POSIX tar interoperable with GNU tar in both directions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const work = join(root, 'work');
        const output = join(root, 'output');
        const long = `${'nested/'.repeat(20)}executable`;
        await mkdir(join(work, long, '..'), { recursive: true });
        await mkdir(join(work, 'empty'), { mode: 0o750 });
        await mkdir(output);
        await writeFile(join(work, long), 'hello', { mode: 0o751 });
        await symlink(long, join(work, 'link'));
        const gnu = join(root, 'gnu.tar.gz');
        const pack = Bun.spawn([
            'tar',
            '--format=posix',
            '-czf',
            gnu,
            '-C',
            root,
            './work',
            './output',
        ]);
        expect(await pack.exited).toBe(0);
        const archive = new EvalV2Archive(join(root, 'archives'));
        await archive.unpack(gnu, join(root, 'restored'));
        expect(await readFile(join(root, 'restored/workspace', long), 'utf8')).toBe(
            'hello'
        );
        expect((await lstat(join(root, 'restored/workspace/empty'))).mode & 0o777).toBe(
            0o750
        );
        const record = await archive.write('portable', work, output);
        expect(record.path).toBe(join(root, 'archives/portable.tar.gz'));
        if (!record.path) throw new Error('Archive not kept');
        await mkdir(join(root, 'plain'));
        const unpack = Bun.spawn([
            'tar',
            '-xzf',
            record.path,
            '-C',
            join(root, 'plain'),
        ]);
        expect(await unpack.exited).toBe(0);
        expect(await readFile(join(root, 'plain/work', long), 'utf8')).toBe('hello');
        expect(await readlink(join(root, 'plain/work/link'))).toBe(long);
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive checks entry types, duplicate names and link parents in either order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    const file: tar.Headers = { name: 'work/a/file', type: 'file', size: 0 };
    const link: tar.Headers = {
        name: 'work/a',
        type: 'symlink',
        linkname: '.',
        size: 0,
    };
    try {
        for (const headers of [
            [file, link],
            [link, file],
            [file, { ...file, name: './work/a/file' }],
            ...['link', 'fifo', 'block-device', 'character-device'].map((type) => [
                { name: 'work/a', type, size: 0, linkname: 'work/b' },
            ]),
            [{ name: 'work/.git/config', type: 'file', size: 0 }],
            [{ name: 'work/a/../b', type: 'file', size: 0 }],
            [{ name: 'work/a', type: 'symlink', linkname: '../output/file', size: 0 }],
            [{ name: 'work/a', type: 'symlink', linkname: 'b\\x', size: 0 }],
        ]) {
            const pack = tar.pack();
            const reading = new Response(pack).arrayBuffer();
            for (const header of headers) {
                // tar-stream's header type is intentionally narrowed before use.
                const type = header.type;
                if (
                    type !== 'file' &&
                    type !== 'symlink' &&
                    type !== 'link' &&
                    type !== 'fifo' &&
                    type !== 'block-device' &&
                    type !== 'character-device'
                )
                    throw new Error('Invalid test header');
                pack.entry({ ...header, type }, Buffer.alloc(0));
            }
            pack.finalize();
            const path = join(root, 'bad.tar.gz');
            await writeFile(path, gzipSync(new Uint8Array(await reading)));
            await expect(
                new EvalV2Archive(root).unpack(path, join(root, 'target'))
            ).rejects.toThrow();
            expect(await readdir(root)).toEqual(['bad.tar.gz']);
        }
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive permits children before directories, hidden roots and bounded restoration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const bytes = TarArchive.pack([
            {
                name: './case/a',
                type: 'file',
                mode: 0o751,
                content: new TextEncoder().encode('check'),
            },
            {
                name: './case/',
                type: 'directory',
                mode: 0o750,
                content: new Uint8Array(),
            },
            {
                name: 'shared/empty',
                type: 'directory',
                mode: 0o700,
                content: new Uint8Array(),
            },
            { name: 'reply', type: 'file', mode: 0o600, content: new Uint8Array() },
            {
                name: 'output',
                type: 'directory',
                mode: 0o755,
                content: new Uint8Array(),
            },
        ]).bytes;
        const path = join(root, 'hidden.tar.gz');
        await writeFile(path, gzipSync(bytes));
        await new EvalV2Archive(root).unpackHidden(path, join(root, 'target'));
        expect(await readFile(join(root, 'target/case/a'), 'utf8')).toBe('check');
        expect((await lstat(join(root, 'target/case'))).mode & 0o777).toBe(0o750);
        await expect(
            new EvalV2Archive(root).unpackHidden(path, join(root, 'target'))
        ).rejects.toThrow('EEXIST');
        await expect(
            new EvalV2Archive(root, 1024).unpackHidden(path, join(root, 'limited'))
        ).rejects.toThrow('size limit');
        expect(await readdir(root)).not.toContain('limited');
    } finally {
        await new EvalFolder(root).remove();
    }
});
