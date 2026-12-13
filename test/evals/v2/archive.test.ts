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
import { EvalFolder } from '../../../src/evals/folder.js';
import { EvalV2Archive } from '../../../src/evals/v2/archive.js';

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
            'workspace/__pycache__',
            'workspace/env',
            'workspace/node_modules',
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
            { path: 'workspace/a', type: 'link', size: 0, mode: 0o777, link: '.' },
            {
                path: 'workspace/b',
                type: 'link',
                size: 0,
                mode: 0o777,
                link: 'a/../outside',
            },
        ];
        const path = join(root, 'bad.gz');
        await writeFile(
            path,
            gzipSync(`${headers.map((header) => JSON.stringify(header)).join('\n')}\n`)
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
    { path: 'workspace/..\\outside', type: 'file', size: 0, mode: 0o644 },
    {
        path: 'workspace/link',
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
            await writeFile(path, gzipSync(`${JSON.stringify(header)}\n`));
            await expect(
                new EvalV2Archive(root).unpack(path, join(root, 'target'))
            ).rejects.toThrow();
            expect(await readdir(root)).toEqual(['bad.gz']);
        } finally {
            await new EvalFolder(root).remove();
        }
    });
}
