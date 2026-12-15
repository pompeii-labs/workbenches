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

test('a copy for checks keeps installed packages, and opening it leaves out the link to Python', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const workspace = join(root, 'workspace');
        const output = join(root, 'output');
        for (const path of [
            join(workspace, 'node_modules'),
            join(workspace, '.venv/bin'),
            output,
        ])
            await mkdir(path, { recursive: true });
        await writeFile(join(workspace, 'node_modules/a'), 'installed');
        await symlink('/usr/bin/python3', join(workspace, '.venv/bin/python3.12'));
        await symlink('python3.12', join(workspace, '.venv/bin/python'));
        const archive = new EvalV2Archive(join(root, 'archives'));
        await expect(
            archive.write('lookalike', workspace, output, [], true)
        ).rejects.toThrow('Absolute symlink');
        await writeFile(join(workspace, '.venv/pyvenv.cfg'), 'home = /usr/bin');
        const { path, omitted } = await archive.write(
            'work',
            workspace,
            output,
            [],
            true
        );
        if (!path) throw new Error('Archive not kept');
        expect(omitted).toEqual([]);
        const graded = join(root, 'graded');
        expect(await archive.unpack(path, graded, undefined, true)).toEqual([]);
        expect(await readlink(join(graded, 'workspace/.venv/bin/python3.12'))).toBe(
            '/usr/bin/python3'
        );
        const opened = join(root, 'opened');
        expect(await archive.unpack(path, opened)).toEqual([
            'work/.venv/bin/python3.12',
        ]);
        expect(await readFile(join(opened, 'workspace/node_modules/a'), 'utf8')).toBe(
            'installed'
        );
        expect(await readdir(join(opened, 'workspace/.venv/bin'))).toEqual(['python']);
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('an archive cannot pass another absolute link off as an environment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const path = join(root, 'bad.gz');
        await writeFile(
            path,
            gzipSync(
                TarArchive.pack([
                    {
                        name: 'work/bin/python',
                        type: 'symlink',
                        mode: 0o777,
                        content: new Uint8Array(),
                        link: '/usr/bin/python3',
                    },
                ]).bytes
            )
        );
        await expect(
            new EvalV2Archive(root).unpack(path, join(root, 'target'), undefined, true)
        ).rejects.toThrow('Unsafe link');
        expect(await readdir(root)).toEqual(['bad.gz']);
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
            new EvalV2Archive(root, 128).unpackHidden(path, join(root, 'limited'))
        ).rejects.toThrow('size limit');
        expect(await readdir(root)).not.toContain('limited');
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive restores every one of many small files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const entries = Array.from({ length: 2000 }, (_, index) => ({
            name: `work/file${index}`,
            type: 'file' as const,
            mode: 0o644,
            content: new Uint8Array([120]),
        }));
        const path = join(root, 'many.tar.gz');
        await writeFile(path, gzipSync(TarArchive.pack(entries).bytes));
        const target = join(root, 'restored');
        await new EvalV2Archive(root).unpack(path, target);
        expect(await readdir(join(target, 'workspace'))).toHaveLength(2000);
        expect(await readFile(join(target, 'workspace/file1999'), 'utf8')).toBe('x');
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive caps compressed input separately from its tenfold expansion allowance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        await mkdir(join(root, 'work'));
        await mkdir(join(root, 'output'));
        await writeFile(join(root, 'work/repeated'), 'x'.repeat(4096));
        const archive = new EvalV2Archive(join(root, 'archives'), 1024);
        const record = await archive.write(
            'compressible',
            join(root, 'work'),
            join(root, 'output')
        );
        expect(record.kept).toBe(true);
        if (!record.path) throw new Error('Archive not kept');
        await archive.unpack(record.path, join(root, 'restored'));
        expect(
            await readFile(join(root, 'restored/workspace/repeated'), 'utf8')
        ).toHaveLength(4096);
        await expect(
            new EvalV2Archive(root, record.bytes - 1).unpack(
                record.path,
                join(root, 'compressed')
            )
        ).rejects.toThrow('Compressed archive');
        await writeFile(join(root, 'work/repeated'), 'x'.repeat(20000));
        const bomb = await archive.write(
            'expansion',
            join(root, 'work'),
            join(root, 'output')
        );
        expect(bomb.kept).toBe(true);
        if (!bomb.path) throw new Error('Archive not kept');
        await expect(archive.unpack(bomb.path, join(root, 'expanded'))).rejects.toThrow(
            'Expanded archive'
        );
        expect(await readdir(root)).not.toContain('expanded');
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('empty archives still restore every required tree root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-archive-'));
    try {
        const path = join(root, 'empty.tar.gz');
        await writeFile(path, gzipSync(TarArchive.pack([]).bytes));
        const archive = new EvalV2Archive(root);
        await archive.unpack(path, join(root, 'work'));
        expect((await readdir(join(root, 'work'))).sort()).toEqual([
            'output',
            'workspace',
        ]);
        await archive.unpackHidden(path, join(root, 'hidden'));
        expect((await readdir(join(root, 'hidden'))).sort()).toEqual([
            'case',
            'output',
            'shared',
        ]);
    } finally {
        await new EvalFolder(root).remove();
    }
});
