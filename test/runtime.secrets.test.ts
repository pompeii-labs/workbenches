import { afterEach, describe, expect, test } from 'bun:test';
import {
    chmod,
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthKeys } from '../src/auth/keys.js';
import { E2BManagedSandboxes } from '../src/runtimes/e2b/managed.js';
import { RuntimeSecretStore } from '../src/runtimes/secrets.js';

const homes: string[] = [];

afterEach(async () => {
    await Promise.all(
        homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))
    );
});

describe('E2B runtime connection', () => {
    test('saves a private host-only key', async () => {
        const home = await temporaryHome();
        const key = 'fixture-e2b-key';
        new RuntimeSecretStore(home).save('e2b', key);
        expect((await stat(join(home, 'auth.secrets.json'))).mode & 0o777).toBe(0o600);
        expect(new RuntimeSecretStore(home).key('e2b')).toBe(key);
        expect(
            E2BManagedSandboxes.connect('a'.repeat(24), { WORKBENCH_HOME: home })
        ).toBeDefined();

        new RuntimeSecretStore(home).remove('e2b');
        expect(new RuntimeSecretStore(home).key('e2b')).toBeUndefined();
    });

    test('lets an environment key override the saved runtime key', async () => {
        const home = await temporaryHome();
        new RuntimeSecretStore(home).save('e2b', 'saved-key');
        expect(RuntimeSecretStore.key('e2b', { WORKBENCH_HOME: home })).toBe(
            'saved-key'
        );
        expect(
            RuntimeSecretStore.key('e2b', {
                WORKBENCH_HOME: home,
                E2B_API_KEY: 'override-key',
            })
        ).toBe('override-key');
    });

    test('rejects exposed, linked, or malformed secret stores without echoing contents', async () => {
        const home = await temporaryHome();
        const store = new RuntimeSecretStore(home);
        store.save('e2b', 'private-key');
        const file = join(home, 'auth.secrets.json');
        await chmod(file, 0o644);
        expect(() => store.key('e2b')).toThrow('not private');
        await chmod(file, 0o600);
        await writeFile(file, '{"api_key":"private-key",', { mode: 0o600 });
        expect(() => store.key('e2b')).toThrow('key store is invalid');
        try {
            store.key('e2b');
        } catch (error) {
            expect(String(error)).not.toContain('private-key');
        }
        const target = join(home, 'target.json');
        await writeFile(target, '{"version":1}', { mode: 0o600 });
        await rm(file);
        await symlink(target, file);
        expect(() => store.key('e2b')).toThrow('Cannot read');
        expect(await readFile(target, 'utf8')).toContain('version');
    });
});

describe('Daytona runtime connection', () => {
    test('saves a private host-only key', async () => {
        const home = await temporaryHome();
        const key = 'fixture-daytona-key';
        new RuntimeSecretStore(home).save('daytona', key);
        expect((await stat(join(home, 'auth.secrets.json'))).mode & 0o777).toBe(0o600);
        expect(new RuntimeSecretStore(home).key('daytona')).toBe(key);
        expect(new RuntimeSecretStore(home).key('e2b')).toBeUndefined();

        new RuntimeSecretStore(home).remove('daytona');
        expect(new RuntimeSecretStore(home).key('daytona')).toBeUndefined();
    });

    test('keeps the E2B and Daytona keys independent', async () => {
        const home = await temporaryHome();
        const store = new RuntimeSecretStore(home);
        store.save('e2b', 'e2b-key');
        store.save('daytona', 'daytona-key');
        expect(store.key('e2b')).toBe('e2b-key');
        expect(store.key('daytona')).toBe('daytona-key');
        store.remove('daytona');
        expect(store.key('e2b')).toBe('e2b-key');
        expect(store.key('daytona')).toBeUndefined();
        store.save('daytona', 'daytona-key');
        store.remove('e2b');
        expect(store.key('e2b')).toBeUndefined();
        expect(store.key('daytona')).toBe('daytona-key');
    });

    test('lets an environment key override the saved runtime key', async () => {
        const home = await temporaryHome();
        new RuntimeSecretStore(home).save('daytona', 'saved-key');
        expect(RuntimeSecretStore.key('daytona', { WORKBENCH_HOME: home })).toBe(
            'saved-key'
        );
        expect(
            RuntimeSecretStore.key('daytona', {
                WORKBENCH_HOME: home,
                DAYTONA_API_KEY: 'override-key',
            })
        ).toBe('override-key');
    });

    test('rejects a store whose Daytona entry holds no key', async () => {
        const home = await temporaryHome();
        await writeFile(
            join(home, 'auth.secrets.json'),
            '{"version":1,"keys":{"DAYTONA_API_KEY":""}}',
            { mode: 0o600 }
        );
        expect(() => new RuntimeSecretStore(home).key('daytona')).toThrow(
            'key store is invalid'
        );
    });
});

test('provisioning reads the same saved keys as model authentication', async () => {
    const home = await temporaryHome();
    const keys = new AuthKeys(home);
    keys.save('E2B_API_KEY', 'placeholder-e2b');
    keys.save('DAYTONA_API_KEY', 'placeholder-daytona');
    keys.save('OPENAI_API_KEY', 'placeholder-model');
    expect(RuntimeSecretStore.key('e2b', { WORKBENCH_HOME: home })).toBe(
        'placeholder-e2b'
    );
    expect(RuntimeSecretStore.key('daytona', { WORKBENCH_HOME: home })).toBe(
        'placeholder-daytona'
    );
    new RuntimeSecretStore(home).remove('e2b');
    expect(keys.names()).toEqual(['DAYTONA_API_KEY', 'OPENAI_API_KEY']);
});

async function temporaryHome(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'workbench-runtime-key-'));
    homes.push(home);
    return home;
}
