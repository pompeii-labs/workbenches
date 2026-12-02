import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerContextStaging } from '../../../src/runners/context/stage.js';
import { DiskRunnerFiles } from '../../../src/runners/files/disk.js';
import { OpenCodeGlobalConfiguration } from '../../../src/runners/opencode/globalconfiguration.js';
import { OpenCodeSkillStaging } from '../../../src/runners/opencode/skills.js';
import type { WorkbenchEventDraft } from '../../../src/runs/events.js';
import {
    FakeOpenCodeServer,
    fixtureConfiguration,
    fixtureWorkbench,
} from './fixture.js';
import { FakeOpenCodeV2Server } from './v2fixture.js';

const roots: string[] = [];
afterEach(async () => {
    for (const root of roots.splice(0)) {
        await rm(root, { recursive: true, force: true });
        expect(await stat(root).catch(() => undefined)).toBeUndefined();
    }
});

async function home() {
    const root = await mkdtemp(join(tmpdir(), 'workbench-opencode-global-test-'));
    roots.push(root);
    return root;
}

test('global detection lists names only, including unreadable config files', async () => {
    const root = await home();
    const directory = join(root, '.config/opencode');
    const listings: string[] = [];
    const detector = new OpenCodeGlobalConfiguration({
        async list(path) {
            listings.push(path);
            return readdir(path);
        },
    });
    expect(await detector.detect({ HOME: root })).toBeUndefined();
    await mkdir(directory, { recursive: true });
    expect(await detector.detect({ HOME: root })).toBeUndefined();
    await writeFile(join(directory, 'README.md'), 'Ignored');
    expect(await detector.detect({ HOME: root })).toBeUndefined();
    for (const name of [
        'config.json',
        'opencode.json',
        'opencode.jsonc',
        'AGENTS.md',
        'plugin',
        'plugins',
        'skill',
        'skills',
        'agent',
        'agents',
        'command',
        'commands',
        'mode',
        'modes',
    ]) {
        const path = join(directory, name);
        await writeFile(path, 'Must never be opened');
        await chmod(path, 0);
        expect(await detector.detect({ HOME: root })).toBe(directory);
        await rm(path);
    }
    expect(listings.every((path) => path === directory)).toBe(true);
    const xdg = join(root, 'xdg');
    await mkdir(join(xdg, 'opencode/skills'), { recursive: true });
    expect(await detector.detect({ HOME: root, XDG_CONFIG_HOME: xdg })).toBe(
        join(xdg, 'opencode')
    );
});

for (const version of [1, 2]) {
    for (const state of ['absent', 'empty', 'populated']) {
        for (const local of [false, true]) {
            test.each([false, true])(
                `OpenCode ${version} ${local ? 'local' : 'docker'} ${state} config warning and isolation, resumed %s`,
                async (resumed) => {
                    const root = await home();
                    const global = join(root, '.config/opencode');
                    if (state !== 'absent') await mkdir(global, { recursive: true });
                    if (state === 'populated')
                        await writeFile(join(global, 'opencode.json'), '{}');
                    const server =
                        version === 1
                            ? new FakeOpenCodeServer()
                            : new FakeOpenCodeV2Server();
                    const events: WorkbenchEventDraft[] = [];
                    const files = new DiskRunnerFiles();
                    const skills = new OpenCodeSkillStaging(
                        files,
                        new RunnerContextStaging(files)
                    );
                    const adapter = server.adapter();
                    await writeFile(
                        join(root, 'instructions.md'),
                        'Fixture instructions'
                    );
                    const workbench = fixtureWorkbench(root, root);
                    const staged = await skills.stage(workbench);
                    const environment = {
                        HOME: root,
                        ...(resumed ? { XDG_CONFIG_HOME: join(root, '.config') } : {}),
                        XDG_DATA_HOME: join(root, 'data'),
                        XDG_CACHE_HOME: join(root, 'cache'),
                        XDG_STATE_HOME: join(root, 'state'),
                    };
                    try {
                        server.sessions.set('ses_native_1', { id: 'ses_native_1' });
                        const session = await adapter.startPrepared(
                            {
                                workbench,
                                workspaceDirectory: root,
                                environment,
                                configuration: fixtureConfiguration(workbench),
                                ...(resumed
                                    ? {
                                          session: {
                                              id: 'test-session',
                                              directory: root,
                                              nativeSessionId: 'ses_native_1',
                                          },
                                      }
                                    : {}),
                                host: {
                                    emit: async (event) => {
                                        events.push(event);
                                    },
                                    requestPermission: async () => 'reject',
                                    requestQuestion: async () => ({
                                        outcome: 'rejected',
                                    }),
                                },
                            },
                            {
                                configDirectory: staged.directory,
                                nativeDatabase: local,
                                launch(build) {
                                    const invocation = build({
                                        hostname: '127.0.0.1',
                                        port: 0,
                                    });
                                    expect(invocation.env.OPENCODE_CONFIG_DIR).toBe(
                                        staged.directory
                                    );
                                    for (const [name, value] of Object.entries(
                                        environment
                                    ))
                                        expect(invocation.env[name]).toBe(value);
                                    expect(invocation.env.XDG_CONFIG_HOME).toBe(
                                        resumed ? join(root, '.config') : undefined
                                    );
                                    return server.launch();
                                },
                            }
                        );
                        try {
                            server.onPrompt = () => server.completeTurn('Done');
                            await session.prompt('First');
                            await session.prompt('Second');
                        } finally {
                            await session.close();
                        }
                        const warnings = events.filter(
                            (event) =>
                                event.type === 'runner.event' &&
                                event.data.native_type === 'warning'
                        );
                        expect(warnings).toEqual(
                            version === 1 && local && state === 'populated'
                                ? [
                                      {
                                          type: 'runner.event',
                                          data: {
                                              native_type: 'warning',
                                              message: `Local OpenCode 1 loads your global OpenCode config from ${global}; results can differ on other machines.`,
                                          },
                                      },
                                  ]
                                : []
                        );
                    } finally {
                        await staged.cleanup();
                        expect(
                            await stat(staged.directory).catch(() => undefined)
                        ).toBeUndefined();
                    }
                }
            );
        }
    }
}
