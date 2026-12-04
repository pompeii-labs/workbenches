import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { EvalCheckFiles } from './checkfiles.js';

test('merges shared and case helpers, rejects path conflicts and refuses symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-check-files-test-'));
    const shared = join(root, 'shared');
    const local = join(root, 'case');
    const bundle = new EvalCheckFiles([shared, local]);
    let prepared: string | undefined;
    try {
        await mkdir(join(shared, 'helpers'), { recursive: true });
        await mkdir(join(shared, 'helpers', 'empty'));
        await mkdir(join(local, 'helpers'), { recursive: true });
        await writeFile(join(shared, 'helpers/shared.txt'), 'shared');
        await writeFile(join(local, 'helpers/case.txt'), 'case');
        const check = join(root, 'check');
        await writeFile(check, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        prepared = await bundle.prepare(check);
        expect(
            await readFile(join(prepared, 'check-files/helpers/shared.txt'), 'utf8')
        ).toBe('shared');
        expect(
            await readFile(join(prepared, 'check-files/helpers/case.txt'), 'utf8')
        ).toBe('case');
        await rm(join(prepared, 'check-files/helpers/empty'), { recursive: true });
        await promisify(execFile)('sh', [join(prepared, 'directories')]);
        expect(
            (await stat(join(prepared, 'check-files/helpers/empty'))).isDirectory()
        ).toBe(true);
        await writeFile(join(local, 'helpers/shared.txt'), 'conflict');
        await expect(bundle.validate()).rejects.toMatchObject({
            code: 'EVAL_CHECK_FILES_CONFLICT',
        });
        await rm(join(local, 'helpers/shared.txt'));
        await symlink(join(shared, 'helpers/shared.txt'), join(local, 'link'));
        await expect(bundle.validate()).rejects.toMatchObject({
            code: 'EVAL_CHECK_FILES_INVALID',
        });
    } finally {
        await bundle.cleanup();
        if (prepared)
            expect(await stat(prepared).catch(() => undefined)).toBeUndefined();
        await rm(root, { recursive: true, force: true });
    }
});
