import { expect, test } from 'bun:test';
import { RemoteGrading } from '../../../src/runtimes/remote/grading.js';
import type { RemoteSandbox } from '../../../src/runtimes/remote/runtime.js';
import { TarArchive, type TarEntry } from '../../../src/runtimes/staging/tar.js';

const empty = new Uint8Array();

test('a sandbox hand-off keeps absolute links into its workspace, relative', async () => {
    const entries: TarEntry[] = [
        { name: './shared/', type: 'directory', mode: 0o755, content: empty },
        {
            name: './shared/index.ts',
            type: 'file',
            mode: 0o644,
            content: new TextEncoder().encode('export {}'),
        },
        {
            name: './web/node_modules/contracts/',
            type: 'directory',
            mode: 0o755,
            content: empty,
        },
        {
            name: './web/node_modules/contracts/index.ts',
            type: 'symlink',
            mode: 0o777,
            content: empty,
            link: '/home/agent/workspace/shared/index.ts',
        },
        {
            name: './hosts',
            type: 'symlink',
            mode: 0o777,
            content: empty,
            link: '/home/agent/workspace/../hosts',
        },
    ];
    const archive = await TarArchive.pack(entries).gzip();
    const sandbox = {
        run: async () => ({ code: 0, stdout: '', stderr: '' }),
        fileSize: async () => archive.byteLength,
        download: async () => new Blob([archive]).stream(),
    } as unknown as RemoteSandbox;
    const omitted: string[] = [];
    const captured = await RemoteGrading.capture(
        sandbox,
        '/home/agent/workspace',
        1024 * 1024,
        (path) => omitted.push(path)
    );
    expect(
        captured.find((entry) => entry.name === 'web/node_modules/contracts/index.ts')
            ?.link
    ).toBe('../../../shared/index.ts');
    expect(captured.some((entry) => entry.name === 'hosts')).toBe(false);
    expect(omitted).toEqual(['hosts']);
});
