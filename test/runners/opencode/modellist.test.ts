import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RunnerSessionHost } from '../../../src/runners/session.js';
import {
    FakeOpenCodeServer,
    fixtureConfiguration,
    fixtureWorkbench,
} from './fixture.js';

const root = await mkdtemp(join(tmpdir(), 'opencode-models-'));
const packageDirectory = join(root, '.workbenches', 'core');
await mkdir(packageDirectory, { recursive: true });
await writeFile(join(packageDirectory, 'instructions.md'), '# OpenCode instructions\n');
afterAll(() => rm(root, { recursive: true, force: true }));

const workbench = fixtureWorkbench(packageDirectory, root);
const configuration = fixtureConfiguration(workbench);
const modelId = configuration.model.slice('openai/'.length).split('#')[0] ?? '';

const host: RunnerSessionHost = {
    emit: async () => {},
    requestPermission: async () => 'allow_once',
    requestQuestion: async () => ({ outcome: 'rejected' }),
};

async function start(listedModels: string[][]): Promise<FakeOpenCodeServer> {
    const server = new FakeOpenCodeServer();
    server.listedModels = listedModels;
    const session = await server.adapter().start({
        workbench,
        workspaceDirectory: '/workspace',
        environment: {},
        configuration,
        host,
    });
    expect(session.id).toBe('ses_native_1');
    await session.close();
    return server;
}

const refreshes = (command: string[] | undefined) =>
    command?.some((part) => part.includes('opencode models --refresh'));

describe('OpenCode model list', () => {
    test('a listed model starts one server and downloads nothing', async () => {
        const server = await start([[modelId]]);
        expect(server.commands).toHaveLength(1);
        expect(refreshes(server.commands[0])).toBe(false);
    });

    test('a model newer than the built-in list downloads the list and starts again', async () => {
        const server = await start([['an-older-model'], ['an-older-model', modelId]]);
        expect(server.commands).toHaveLength(2);
        expect(refreshes(server.commands[1])).toBe(true);
        expect(server.commands[1]?.slice(4)).toEqual(server.commands[0] ?? []);
        expect(server.createdSessions).toBe(1);
        expect(server.kills).toBe(2);
    });

    test('a model that is never listed starts again only once', async () => {
        const server = await start([['an-older-model']]);
        expect(server.commands).toHaveLength(2);
        expect(server.createdSessions).toBe(1);
    });

    test('a server that cannot list its models is used as it is', async () => {
        const server = await start([]);
        expect(server.commands).toHaveLength(1);
        expect(server.createdSessions).toBe(1);
    });
});
