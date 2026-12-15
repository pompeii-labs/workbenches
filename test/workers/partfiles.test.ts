import { expect, test } from 'bun:test';
import { createWriteStream } from 'node:fs';
import {
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { EvalFolder } from '../../src/evals/folder.js';
import { WorkerPartFiles } from '../../src/workers/partfiles.js';

test('download failures redact assigned signed capabilities from diagnostics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-transfer-'));
    const url =
        'https://signed.example.test/files?signature=placeholder-private-signature';
    try {
        const files = new WorkerPartFiles(
            'https://api.example.test',
            root,
            async () => {
                throw new Error(
                    `Could not fetch ${url}: placeholder-private-signature`
                );
            }
        );
        const failure = await files
            .archive(url, false)
            .catch((error: unknown) => error);
        expect(String(failure)).not.toContain('placeholder-private-signature');
        expect(String(failure)).not.toContain(url);
        expect(await readdir(root)).toEqual([]);
    } finally {
        await new EvalFolder(root).remove();
    }
});

test('archive downloads allow the API origin and assigned HTTPS hosts without forwarding credentials or redirects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-transfer-'));
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const downloader = new WorkerPartFiles(
        'http://api.example.test',
        root,
        async (input, init) => {
            seen.push({ url: String(input), ...(init ? { init } : {}) });
            return new Response('', {
                status: 302,
                headers: { Location: 'http://private.test/files' },
            });
        }
    );
    try {
        for (const url of [
            'http://api.example.test/files',
            'https://signed.example.test/files?signature=placeholder',
        ])
            await expect(downloader.archive(url, false)).rejects.toThrow('HTTP 302');
        for (const url of [
            'http://private.test/files',
            'file:///etc/passwd',
            'https://user:placeholder@api.example.test/files',
        ])
            await expect(downloader.archive(url, false)).rejects.toThrow('Archive URL');
        expect(seen).toHaveLength(2);
        expect(
            seen.every(({ init }) => init?.redirect === 'manual' && !init.headers)
        ).toBe(true);
        expect(await readdir(root)).toEqual([]);
    } finally {
        await new EvalFolder(root).remove();
    }
});

for (const failure of ['too large', 'interrupted', 'cancelled', 'disk full'] as const) {
    test(`streamed archive ${failure} leaves no download or partial tree`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-transfer-'));
        const controller = new AbortController();
        let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
        const downloader = new WorkerPartFiles(
            'https://api.example.test',
            root,
            async () => {
                if (failure === 'disk full') {
                    return new Response(new Uint8Array(16));
                }
                return new Response(
                    new ReadableStream<Uint8Array>({
                        start(input) {
                            stream = input;
                        },
                    })
                );
            },
            32,
            (path) =>
                failure === 'disk full'
                    ? new Writable({
                          write(_chunk, _encoding, callback) {
                              callback(
                                  Object.assign(new Error('No space left on device'), {
                                      code: 'ENOSPC',
                                  })
                              );
                          },
                      })
                    : createWriteStream(path, { mode: 0o600, flags: 'wx' })
        );
        try {
            const downloading = downloader.archive(
                'https://api.example.test/files',
                false,
                controller.signal
            );
            void downloading.catch(() => {});
            await Bun.sleep(10);
            if (failure === 'too large') {
                stream?.enqueue(new Uint8Array(64));
                stream?.close();
            }
            if (failure === 'interrupted')
                stream?.error(new Error('Download interrupted'));
            if (failure === 'cancelled') controller.abort();
            await expect(downloading).rejects.toThrow(
                failure === 'disk full' ? 'No space left on device' : undefined
            );
            await chmod(root, 0o700);
            expect(await readdir(root)).toEqual([]);
        } finally {
            await chmod(root, 0o700);
            await new EvalFolder(root).remove();
        }
    });
}

test('cleanup repairs owned read-only folders without following links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-transfer-'));
    const outside = await mkdtemp(join(tmpdir(), 'workbench-transfer-'));
    try {
        await mkdir(join(root, 'readonly'));
        await writeFile(join(root, 'readonly/file'), 'kept until cleanup');
        await symlink(outside, join(root, 'readonly/link'));
        await chmod(outside, 0o500);
        await chmod(join(root, 'readonly'), 0o500);
        await new EvalFolder(root).remove();
        expect(await stat(root).catch(() => undefined)).toBeUndefined();
        expect((await stat(outside)).isDirectory()).toBe(true);
        expect((await stat(outside)).mode & 0o777).toBe(0o500);
    } finally {
        await new EvalFolder(root).remove();
        await new EvalFolder(outside).remove();
    }
});
