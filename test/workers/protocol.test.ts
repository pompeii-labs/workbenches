import { describe, expect, test } from 'bun:test';

import { parseServerMessage, WORKER_PROTOCOL } from '../../src/workers/protocol.js';

const start = {
    type: 'run.start',
    run_id: 'run_1',
    session_id: 'ses_1',
    started_by: { member_id: 'mem_1' },
    runtime: 'docker',
    workbench: { version_id: 'wv_1', download_url: 'https://example.test/package' },
    image_pull: {
        registry: 'images.example.test',
        username: 'workbench',
        password: 'MUST_NOT_RENDER_CREDENTIAL',
        expires_at: '2030-01-01T00:00:00Z',
    },
    task: 'Build a pirate game',
    max_minutes: 30,
    workspace: {
        repository: 'acme/game',
        ref: 'main',
        branch: 'wb/run_1',
        credential: 'placeholder-credential',
        url: 'https://api.example.test/acme/game.git',
    },
    env: { OPENROUTER_API_KEY: 'placeholder-key' },
    auth: 'openrouter',
    run_token: 'placeholder-run-token',
};

describe('worker protocol', () => {
    test('accepts direct clone metadata only for the exact GitHub origin', () => {
        const clone = {
            url: 'https://github.com/acme/game.git',
            credential: 'FAKE_CLONE_TOKEN',
        };
        const parse = (value: unknown) =>
            parseServerMessage(
                JSON.stringify({
                    ...start,
                    workspace: { ...start.workspace, clone: value },
                })
            );
        expect(parse(clone)).toMatchObject({ workspace: { clone } });
        for (const url of [
            'https://other.example/acme/game.git',
            'http://github.com/acme/game.git',
            'https://github.com:444/acme/game.git',
            'https://github.com.other.example/acme/game.git',
            'not a URL',
            'https://user:FAKE_TOKEN@github.com/acme/game.git',
        ]) {
            expect(parse({ ...clone, url })).toMatchObject({
                workspace: { clone: null },
            });
        }
        for (const value of [
            null,
            {},
            { url: clone.url },
            { ...clone, credential: 3 },
        ]) {
            expect(parse(value)).toMatchObject({ workspace: { clone: null } });
        }
    });
    test('parses every server message', () => {
        expect(
            parseServerMessage(
                JSON.stringify({
                    type: 'welcome',
                    worker: { id: 'wrk_1', slug: 'mini' },
                    organization: 'acme',
                    stored: [{ run_id: 'run_1', sequence: 4 }],
                })
            )
        ).toEqual({
            type: 'welcome',
            worker: { id: 'wrk_1', slug: 'mini' },
            organization: 'acme',
            stored: [{ run_id: 'run_1', sequence: 4 }],
        });
        expect(parseServerMessage(JSON.stringify(start))).toEqual({
            ...start,
            type: 'run.start',
        });
        expect(
            parseServerMessage(
                JSON.stringify({
                    type: 'command',
                    command_id: 'cmd_1',
                    run_id: 'run_1',
                    kind: 'steer',
                    payload: { text: 'Use TypeScript' },
                })
            )
        ).toEqual({
            type: 'command',
            command_id: 'cmd_1',
            run_id: 'run_1',
            kind: 'steer',
            payload: { text: 'Use TypeScript' },
        });
        expect(
            parseServerMessage(
                JSON.stringify({ type: 'stored', run_id: 'run_1', sequence: 9 })
            )
        ).toEqual({ type: 'stored', run_id: 'run_1', sequence: 9 });
    });

    test('parses a run.start without a member, image pull, workspace, or auth', () => {
        const parsed = parseServerMessage(
            JSON.stringify({
                ...start,
                started_by: { member_id: null },
                image_pull: null,
                workspace: null,
                auth: null,
            })
        );
        expect(parsed).toMatchObject({
            started_by: { member_id: null },
            image_pull: null,
            workspace: null,
            auth: null,
        });
    });

    test('refuses a run.start missing a field the server always sends', () => {
        for (const field of ['started_by', 'env', 'max_minutes'])
            expect(() =>
                parseServerMessage(JSON.stringify({ ...start, [field]: undefined }))
            ).toThrow(`run.start.${field}`);
    });

    test('parses a public repository without a credential or a branch', () => {
        const parsed = parseServerMessage(
            JSON.stringify({
                ...start,
                workspace: {
                    repository: 'acme/game',
                    url: 'https://github.com/acme/game.git',
                    ref: 'abc123',
                    branch: null,
                    credential: null,
                },
            })
        );
        expect(parsed).toMatchObject({
            workspace: {
                repository: 'acme/game',
                url: 'https://github.com/acme/game.git',
                ref: 'abc123',
                branch: null,
                credential: null,
            },
        });
    });

    test('refuses a workspace address with a credential or without a ref', () => {
        const workspace = start.workspace;
        expect(() =>
            parseServerMessage(
                JSON.stringify({
                    ...start,
                    workspace: {
                        ...workspace,
                        url: 'https://workbenches:MUST_NOT_RENDER@github.com/acme/game.git',
                    },
                })
            )
        ).toThrow('run.start.workspace.url');
        expect(() =>
            parseServerMessage(
                JSON.stringify({
                    ...start,
                    workspace: { ...workspace, ref: undefined },
                })
            )
        ).toThrow('run.start.workspace.ref');
    });

    test('protocol 3 round-trips auth and has no sign-in relay', () => {
        expect(WORKER_PROTOCOL).toBe(3);
        for (const auth of ['native', 'openrouter', null]) {
            const message = { ...start, type: 'run.start' as const, auth };
            expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
        }
        expect(
            parseServerMessage(
                JSON.stringify({ ...start, auth: undefined, connection: 'native' })
            )
        ).toMatchObject({ auth: null });
        for (const suffix of [
            'start',
            'update',
            'output',
            'attach',
            'input',
            'resize',
            'secret',
            'cancel',
        ])
            expect(
                parseServerMessage(JSON.stringify({ type: `connect.${suffix}` }))
            ).toBeUndefined();
        expect(() => parseServerMessage(JSON.stringify({ ...start, auth: 3 }))).toThrow(
            'run.start.auth'
        );
    });

    test('ignores unknown types and refuses malformed known ones', () => {
        expect(
            parseServerMessage(JSON.stringify({ type: 'future.message' }))
        ).toBeUndefined();
        expect(() => parseServerMessage('not json')).toThrow('not JSON');
        expect(() =>
            parseServerMessage(JSON.stringify({ ...start, run_token: undefined }))
        ).toThrow('run.start.run_token');
        expect(() =>
            parseServerMessage(JSON.stringify({ ...start, env: { 'BAD NAME': 'x' } }))
        ).toThrow('run.start.env');
        expect(() =>
            parseServerMessage(
                JSON.stringify({
                    type: 'command',
                    command_id: 'cmd_1',
                    run_id: 'run_1',
                    kind: 'delete',
                })
            )
        ).toThrow('command.kind');
    });
});
