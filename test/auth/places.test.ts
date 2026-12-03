import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoginPlaces } from '../../src/auth/places.js';
import { RunnerRegistry } from '../../src/runners/registry.js';

const homes: string[] = [];
const runners = RunnerRegistry.standard();
const claude = runners.find('claude-code');
const opencode = runners.find('opencode');
const pi = runners.find('pi');

afterEach(async () => {
    await Promise.all(
        homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))
    );
});

async function home(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-login-places-'));
    homes.push(directory);
    return directory;
}

test('the CLI keeps logins under its home; a worker names a member folder instead', () => {
    const places = new LoginPlaces('/home/person/.workbench');
    expect(places.root({})).toBe('/home/person/.workbench/logins');
    expect(
        places.root({ WORKBENCH_CREDENTIAL_ROOT: '/worker/members/mem_1/.local/share' })
    ).toBe('/worker/members/mem_1/.local/share');
});

test('one place serves local and Docker, except where a container cannot read the login', () => {
    const root = '/home/person/.workbench/logins';
    for (const platform of ['darwin', 'linux'] as const) {
        const places = new LoginPlaces('/home/person/.workbench', platform);
        for (const runner of [opencode, pi]) {
            expect(places.place(root, runner, 'local')).toBe(root);
            expect(places.place(root, runner, 'docker')).toBe(root);
        }
        expect(places.place(root, claude, 'local')).toBe(root);
    }
    const linux = new LoginPlaces('/home/person/.workbench', 'linux');
    expect(linux.place(root, claude, 'docker')).toBe(root);
    // A Mac keeps the Claude Code login in its keychain, which no container reads.
    const mac = new LoginPlaces('/home/person/.workbench', 'darwin');
    expect(mac.place(root, claude, 'docker')).toBe(join(root, 'docker'));
    // A bound environment already names the Docker place; binding again never nests it.
    expect(mac.place(join(root, 'docker'), claude, 'docker')).toBe(
        join(root, 'docker')
    );
});

test('binds local and Docker runs to a private place and leaves sandboxes alone', async () => {
    const directory = await home();
    const mac = new LoginPlaces(directory, 'darwin');
    const bound = mac.bind({ PATH: '/bin' }, claude, 'docker');
    const place = join(directory, 'logins', 'docker');
    expect(bound).toEqual({ PATH: '/bin', WORKBENCH_CREDENTIAL_ROOT: place });
    expect((await stat(place)).mode & 0o777).toBe(0o700);
    expect(mac.bind(bound, claude, 'docker').WORKBENCH_CREDENTIAL_ROOT).toBe(place);
    for (const runtime of ['e2b', 'daytona'])
        expect(mac.bind({ PATH: '/bin' }, claude, runtime)).toEqual({ PATH: '/bin' });
});
