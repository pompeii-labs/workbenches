import { afterEach, expect, test } from 'bun:test';
import {
    chmod,
    mkdtemp,
    readdir,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthKeys } from '../../src/auth/keys.js';

const homes: string[] = [];
afterEach(async () => {
    await Promise.all(
        homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))
    );
});

test('stores keys privately and atomically, with environment taking precedence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-auth-'));
    homes.push(root);
    const home = join(root, 'home');
    const keys = new AuthKeys(home);
    keys.save('OPENROUTER_API_KEY', 'placeholder-stored-key');
    expect(keys.key('OPENROUTER_API_KEY', {})).toBe('placeholder-stored-key');
    expect(
        keys.key('OPENROUTER_API_KEY', { OPENROUTER_API_KEY: 'placeholder-env-key' })
    ).toBe('placeholder-env-key');
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect((await stat(join(home, 'auth.secrets.json'))).mode & 0o777).toBe(0o600);
    expect(await readdir(home)).toEqual(['auth.secrets.json']);
    expect(keys.names()).toEqual(['OPENROUTER_API_KEY']);
    expect(JSON.stringify(keys)).not.toContain('placeholder-stored-key');
    const inode = (await stat(join(home, 'auth.secrets.json'))).ino;
    keys.save('OPENAI_API_KEY', 'placeholder-second-key');
    expect((await stat(join(home, 'auth.secrets.json'))).ino).not.toBe(inode);
    expect(keys.names()).toEqual(['OPENAI_API_KEY', 'OPENROUTER_API_KEY']);
    keys.remove('OPENROUTER_API_KEY');
    expect(keys.names()).toEqual(['OPENAI_API_KEY']);
});

test('fails closed on exposed, linked and malformed stores without echoing contents', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-auth-'));
    homes.push(home);
    const keys = new AuthKeys(home);
    keys.save('OPENAI_API_KEY', 'placeholder-private-key');
    const path = join(home, 'auth.secrets.json');
    await chmod(path, 0o644);
    expect(() => keys.names()).toThrow('not private');
    // An inherited key does not require opening a stored credential.
    expect(keys.key('OPENAI_API_KEY', { OPENAI_API_KEY: 'placeholder-env' })).toBe(
        'placeholder-env'
    );
    await chmod(path, 0o600);
    await writeFile(path, '{"placeholder-private-key":', { mode: 0o600 });
    expect(() => keys.names()).toThrow('key store is invalid');
    await rm(path);
    const target = join(home, 'target');
    await writeFile(target, '{}', { mode: 0o600 });
    await symlink(target, path);
    expect(() => keys.names()).toThrow('Cannot read');
});

test('rejects invalid keys without including their value in errors', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-auth-'));
    homes.push(home);
    expect(() =>
        new AuthKeys(home).save('OPENAI_API_KEY', 'placeholder secret')
    ).toThrow('single value');
    const keys = new AuthKeys(home);
    keys.save('OPENAI_API_KEY', 'QUJDRA==');
    expect(keys.key('OPENAI_API_KEY', {})).toBe('QUJDRA==');
    expect(() => keys.save('OPENAI_API_KEY', 'OPENAI_API_KEY=placeholder')).toThrow(
        'NAME= prefix'
    );
});
