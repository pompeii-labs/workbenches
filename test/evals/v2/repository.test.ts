import { afterEach, expect, test } from 'bun:test';
import {
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalV2Repository } from '../../../src/evals/v2/repository.js';
import { EvalV2Staging } from '../../../src/evals/v2/staging.js';
import { EvalV2TreeFiles } from '../../../src/evals/v2/treefiles.js';
import { EvalWorkspace } from '../../../src/evals/workspace.js';

const roots: string[] = [];
afterEach(async () => {
    for (const root of roots.splice(0))
        await rm(root, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
    const child = Bun.spawn(
        [
            'git',
            '-c',
            'user.name=Workbench',
            '-c',
            'user.email=eval@workbench.invalid',
            '-c',
            'commit.gpgSign=false',
            '-c',
            'core.hooksPath=/dev/null',
            ...args,
        ],
        {
            cwd,
            stdout: 'pipe',
            stderr: 'pipe',
            env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
        }
    );
    const text = await new Response(child.stdout).text();
    const error = await new Response(child.stderr).text();
    if (await child.exited) throw new Error(error);
    return text.trim();
}

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-repository-test-'));
    roots.push(root);
    const repository = join(root, 'source');
    await mkdir(repository);
    await git(repository, 'init', '--quiet', '--template=', '--initial-branch=main');
    await writeFile(join(repository, 'base.txt'), 'base\n');
    await git(repository, 'add', '.');
    await git(repository, 'commit', '--quiet', '-m', 'Initial files');
    const first = await git(repository, 'rev-parse', 'HEAD');
    await git(repository, 'checkout', '--quiet', '-b', 'other');
    await writeFile(join(repository, 'run'), '#!/bin/sh\nexit 0\n');
    await chmod(join(repository, 'run'), 0o755);
    await writeFile(
        join(repository, '.gitattributes'),
        'raw.txt text eol=crlf export-subst\n'
    );
    await writeFile(join(repository, 'raw.txt'), '$Format:%H$\n');
    await writeFile(join(repository, 'binary'), new Uint8Array([0, 255, 128, 10]));
    await symlink('base.txt', join(repository, 'link'));
    await git(repository, 'add', '.');
    await git(repository, 'commit', '--quiet', '-m', 'Portable files');
    const commit = await git(repository, 'rev-parse', 'HEAD');
    await git(repository, 'checkout', '--quiet', 'main');
    const staging = new EvalV2Staging();
    let requests = 0;
    const reader = new EvalV2Repository(
        staging,
        { PATH: process.env.PATH, HOME: root },
        {
            async locate(_repository, name) {
                requests++;
                const resolved = await git(
                    repository,
                    'rev-parse',
                    '--verify',
                    `${name}^{commit}`
                );
                return { url: `file://${repository}`, commit: resolved };
            },
        }
    );
    return {
        root,
        repository,
        first,
        commit,
        reader,
        staging,
        requests: () => requests,
    };
}

test('reads full and short off-branch commits once from objects, preserving bytes, links and modes', async () => {
    const value = await fixture();
    try {
        const [full, short] = await Promise.all([
            value.reader.resolve('example/app', value.commit),
            value.reader.resolve('example/app', value.commit.slice(0, 8)),
        ]);
        expect(short).toBe(full);
        expect(await value.reader.resolve('example/app', value.commit)).toBe(full);
        expect(value.requests()).toBe(2);
        expect(full.commit).toBe(value.commit);
        expect(new TextDecoder().decode(full.files.get('raw.txt')?.bytes)).toBe(
            '$Format:%H$\n'
        );
        expect(full.files.get('run')?.mode).toBe(0o755);
        expect(full.files.get('link')?.link).toBe('base.txt');
        expect(full.files.get('binary')?.bytes).toEqual(
            new Uint8Array([0, 255, 128, 10])
        );
        const cache = await value.staging.directory();
        expect(
            (await readdir(join(cache, '..'))).filter((name) =>
                name.startsWith('files')
            )
        ).toHaveLength(2);
        await expect(value.reader.resolve('example/app', '00000000')).rejects.toThrow(
            /example\/app.*00000000/
        );
        const earlier = await value.reader.resolve('example/app', value.first);
        expect([...earlier.files.keys()]).toEqual(['base.txt']);
    } finally {
        await value.staging.cleanup();
    }
});

test('agent workspace has one anonymous baseline, no remote and no original commit anywhere', async () => {
    const value = await fixture();
    const workspace = new EvalWorkspace();
    try {
        const full = await value.reader.resolve('example/app', value.commit);
        const seed = await value.staging.directory();
        await new EvalV2TreeFiles(seed).write(full);
        const directory = await workspace.createSnapshot(seed);
        expect(await readlink(join(directory, 'link'))).toBe('base.txt');
        expect((await stat(join(directory, 'run'))).mode & 0o111).toBe(0o111);
        expect(await git(directory, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(await git(directory, 'remote')).toBe('');
        expect(await git(directory, 'show', '-s', '--format=%an <%ae>')).toBe(
            'Workbench <eval@workbench.invalid>'
        );
        const walk = async (path: string): Promise<void> => {
            for (const item of await readdir(path, { withFileTypes: true })) {
                const target = join(path, item.name);
                expect(item.name).not.toContain(value.commit);
                if (item.isDirectory()) await walk(target);
                else if (item.isFile())
                    expect(
                        (await readFile(target)).includes(Buffer.from(value.commit))
                    ).toBe(false);
            }
        };
        await walk(directory);
    } finally {
        await workspace.cleanup();
        await value.staging.cleanup();
    }
});

test('refuses more than 500 MiB before reading blobs and reports the size', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-size-test-'));
    roots.push(root);
    const bin = join(root, 'bin');
    await mkdir(bin);
    const commit = 'a'.repeat(40);
    const size = 500 * 1024 * 1024 + 1;
    await writeFile(
        join(bin, 'git'),
        `#!/bin/sh
case " $* " in
  *" init "*|*" fetch "*) exit 0 ;;
  *" rev-parse "*) printf '${commit}\\n' ;;
  *" ls-tree "*) printf '100644 blob ${commit} ${size}\\tlarge\\000' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 }
    );
    const staging = new EvalV2Staging();
    try {
        const repository = new EvalV2Repository(
            staging,
            { PATH: bin, HOME: root },
            {
                async locate() {
                    return { url: 'file:///example', commit };
                },
            }
        );
        await expect(repository.resolve('example/app', commit)).rejects.toThrow(
            `example/app has ${size} bytes`
        );
    } finally {
        await staging.cleanup();
    }
});

for (const kind of [
    'submodule',
    'lfs',
    'escaping',
    'absolute',
    'indirect',
    'repeated',
]) {
    test(`refuses ${kind} with its path`, async () => {
        const value = await fixture();
        try {
            const path = 'unsupported';
            if (kind === 'submodule')
                await git(
                    value.repository,
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `160000,${value.first},${path}`
                );
            else {
                if (kind === 'lfs')
                    await writeFile(
                        join(value.repository, path),
                        `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 1\n`
                    );
                else if (kind === 'indirect' || kind === 'repeated') {
                    await symlink('.', join(value.repository, 'inside'));
                    await symlink(
                        kind === 'repeated'
                            ? 'inside/inside/../../outside'
                            : 'inside/../outside',
                        join(value.repository, path)
                    );
                    await git(value.repository, 'add', 'inside');
                } else
                    await symlink(
                        kind === 'absolute' ? '/outside' : '../outside',
                        join(value.repository, path)
                    );
                await git(value.repository, 'add', path);
            }
            await git(value.repository, 'commit', '--quiet', '-m', 'Unsupported entry');
            const commit = await git(value.repository, 'rev-parse', 'HEAD');
            await expect(value.reader.resolve('example/app', commit)).rejects.toThrow(
                path
            );
        } finally {
            await value.staging.cleanup();
        }
    });
}
