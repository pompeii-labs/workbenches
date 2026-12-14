import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { OpenCodeProgress } from '../../../src/runners/opencode/progress.js';
import type { OpenCodeServerSession } from '../../../src/runners/opencode/session.js';
import type {
    RunnerPermissionDecision,
    RunnerPermissionRequest,
    RunnerSessionHost,
} from '../../../src/runners/session.js';
import type { WorkbenchEventDraft } from '../../../src/runs/index.js';
import {
    contractToolPart,
    FakeOpenCodeServer,
    fixtureConfiguration,
    fixtureWorkbench,
    settled,
} from './fixture.js';

const root = await mkdtemp(join(tmpdir(), 'opencode-resume-'));
const packageDirectory = join(root, '.workbenches', 'core');
await mkdir(packageDirectory, { recursive: true });
await writeFile(join(packageDirectory, 'instructions.md'), '# OpenCode instructions\n');
afterAll(() => rm(root, { recursive: true, force: true }));

const workbench = fixtureWorkbench(packageDirectory, root);

/** A host that records events and lets a test fail or answer what it is asked. */
class RecordingHost implements RunnerSessionHost {
    readonly events: WorkbenchEventDraft[] = [];
    /** Event types whose next emit throws, once each, without recording the event. */
    readonly failOnce = new Set<string>();
    /** Storing this output text fails, once, after `textGate` settles. */
    failText: string | undefined;
    textGate: Promise<void> | undefined;
    /** Permission ids that are never answered. */
    readonly unanswered = new Set<string>();
    readonly permissions: string[] = [];
    readonly withdrawn: string[] = [];

    async withdrawRequest(id: string): Promise<void> {
        this.withdrawn.push(id);
    }

    async emit(event: WorkbenchEventDraft): Promise<void> {
        if (this.failOnce.delete(event.type)) throw new Error('host storage failed');
        if (this.failText !== undefined && event.data.text === this.failText) {
            this.failText = undefined;
            await this.textGate;
            throw new Error('host storage failed');
        }
        this.events.push(event);
    }

    async requestPermission(
        request: RunnerPermissionRequest
    ): Promise<RunnerPermissionDecision> {
        this.permissions.push(request.id);
        if (this.unanswered.has(request.id)) return new Promise(() => {});
        return 'allow_once';
    }

    async requestQuestion() {
        return { outcome: 'rejected' as const };
    }

    ofType(type: string) {
        return this.events.filter((event) => event.type === type);
    }

    get texts() {
        return this.ofType('output.text').map((event) => event.data.text);
    }
}

const start = async (server: FakeOpenCodeServer, host: RecordingHost) =>
    (await server.adapter().start({
        workbench,
        workspaceDirectory: '/workspace',
        environment: {},
        configuration: fixtureConfiguration(workbench),
        host,
        session: {
            id: 'session_fixture',
            directory: '/tmp/session-fixture',
            nativeSessionId: 'ses_native_1',
        },
    })) as OpenCodeServerSession;

/** What the server holds once the turn has finished. */
function finishedTranscript(input: string, text = 'Hello, world') {
    return [
        { info: { id: input, role: 'user' }, parts: [] },
        {
            info: {
                id: 'message_1',
                role: 'assistant',
                parentID: input,
                finish: 'stop',
                time: { created: 1, completed: 2 },
            },
            parts: [
                { id: 'step_start_1', messageID: 'message_1', type: 'step-start' },
                {
                    id: 'part_message_1',
                    messageID: 'message_1',
                    type: 'text',
                    text,
                },
                { ...contractToolPart('completed'), id: 'tool_part_1' },
                {
                    id: 'finish_1',
                    messageID: 'message_1',
                    type: 'step-finish',
                    reason: 'stop',
                    tokens: { total: 12, input: 5, output: 7 },
                    cost: 0.001,
                },
            ],
        },
    ];
}

/** A turn that dropped its stream after `Hello` and a running tool call. */
function dropAfterHello(server: FakeOpenCodeServer) {
    server.onPrompt = () => {
        server.emit('session.status', { status: { type: 'busy' } });
        server.emitAssistantText('message_1', server.currentInputMessageId(), 'Hello');
        server.emit('message.part.updated', {
            part: contractToolPart('running'),
        });
        // The connection drops here. The rest of the turn happens unseen.
        setTimeout(() => server.failEventStream(), 5);
    };
}

describe('OpenCode turn resume', () => {
    test('starts from the generic saved progress option', async () => {
        const server = new FakeOpenCodeServer();
        // Saved as OpenCode saves it, with no runner name.
        const progress: OpenCodeProgress = {
            sessionId: 'ses_native_1',
            inputMessageId: 'msg_saved',
            text: { part_saved: 5 },
            startedTools: ['tool_saved'],
            completedTools: [],
            finishedSteps: [],
        };
        const session = await server.adapter().start({
            workbench,
            workspaceDirectory: '/workspace',
            environment: {},
            configuration: fixtureConfiguration(workbench),
            host: new RecordingHost(),
            progress,
        });
        try {
            expect(session.id).toBe(progress.sessionId);
            expect(session.progress?.()).toEqual(progress);
            expect(server.createdSessions).toBe(0);
            expect(server.resumedSessions).toBe(1);
        } finally {
            await session.close();
        }
    });

    test('delivers output and usage produced while the stream was down, once and in order', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        dropAfterHello(server);
        await expect(session.prompt('work')).rejects.toThrow(
            'OpenCode event stream failed'
        );
        expect(host.texts).toEqual(['Hello']);
        expect(host.ofType('tool.started')).toHaveLength(1);

        server.transcript = finishedTranscript(server.currentInputMessageId());
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });

        expect(server.eventSubscriptions).toBe(2);
        expect(host.texts).toEqual(['Hello', ', world']);
        // The tool call started before the drop is not reported again.
        expect(host.ofType('tool.started')).toHaveLength(1);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toEqual([
            {
                type: 'usage.updated',
                data: {
                    kind: 'delta',
                    total_tokens: 12,
                    input_tokens: 5,
                    output_tokens: 7,
                    cost_usd: 0.001,
                },
            },
        ]);
        expect(host.ofType('output.text').map((event) => event.data.id)).toEqual([
            'output_message_1',
            'output_message_1',
        ]);
        expect(session.progress().text).toEqual({ part_message_1: 12 });
        await session.close();
    });

    test('a stream that ends on its own is a lost stream, and resume recovers the turn', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'Hello'
            );
            // Nothing more will ever arrive on this stream.
            server.endEventStream();
        };
        await expect(session.prompt('work')).rejects.toThrow(
            'OpenCode event stream failed'
        );
        server.transcript = finishedTranscript(server.currentInputMessageId());
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Hello', ', world']);
        expect(server.eventSubscriptions).toBe(2);
        await session.close();
    });

    test('asks the host again for a request OpenCode still waits on, and its answer finishes the turn', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    time: { created: 1 },
                },
                parts: [],
            },
        ];
        // Asked before this session existed, on a stream it never saw.
        server.pendingPermissions = [
            {
                id: 'perm_waiting',
                sessionID: 'ses_native_1',
                permission: 'external_directory',
                patterns: ['/outside/*'],
                always: [],
            },
        ];
        // The new stream repeats the same request while the transcript is read.
        server.onTranscriptRead = () =>
            server.emit('permission.asked', server.pendingPermissions[0] ?? {});
        server.onPermissionReply = () => {
            server.pendingPermissions = [];
            server.completeTurn('approved');
        };
        const host = new RecordingHost();
        const session = await start(server, host);

        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'completed' });
        // Listed and repeated, it is still put to the host once and answered once.
        expect(host.permissions).toEqual(['perm_waiting']);
        expect(server.permissionReplies).toEqual([{ reply: 'once' }]);
        await session.close();
    });

    test('a request its turn gave up on is withdrawn from the host, then asked again on resume', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        host.unanswered.add('perm_open');
        const session = await start(server, host);
        const permission = {
            id: 'perm_open',
            sessionID: 'ses_native_1',
            permission: 'external_directory',
            patterns: ['/outside/*'],
            always: [],
        };
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'Hello'
            );
            server.emit('permission.asked', permission);
        };
        const turn = session.prompt('work').catch((error: Error) => error);
        for (let tries = 0; tries < 200 && host.permissions.length === 0; tries++) {
            await Bun.sleep(1);
        }
        expect(host.permissions).toEqual(['perm_open']);
        server.pendingPermissions = [permission];
        server.transcript = [
            { info: { id: server.currentInputMessageId(), role: 'user' }, parts: [] },
        ];
        // The stream drops while the host still has the request open.
        server.failEventStream();
        expect(String(await turn)).toContain('OpenCode event stream failed');
        for (let tries = 0; tries < 200 && host.withdrawn.length === 0; tries++) {
            await Bun.sleep(1);
        }
        expect(host.withdrawn).toEqual(['perm_open']);

        // OpenCode still waits on it, so the resumed turn asks again.
        const resumed = session.resumeTurn();
        for (let tries = 0; tries < 200 && host.permissions.length < 2; tries++) {
            await Bun.sleep(1);
        }
        expect(host.permissions).toEqual(['perm_open', 'perm_open']);
        expect(await settled(resumed)).toBe(false);
        await session.close();
    });

    test('an answer OpenCode never took does not hold up the requests behind it', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        const waiting = ['perm_first', 'perm_second'].map((id) => ({
            id,
            sessionID: 'ses_native_1',
            permission: 'external_directory',
            patterns: ['/outside/*'],
            always: [],
        }));
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            for (const request of waiting) server.emit('permission.asked', request);
        };
        // OpenCode freezes with the first answer on its way.
        server.permissionReplyGate = new Promise(() => {});
        const turn = session.prompt('work').catch((error: Error) => error);
        for (let tries = 0; tries < 200 && !server.permissionReplies.length; tries++) {
            await Bun.sleep(1);
        }
        expect(host.permissions).toEqual(['perm_first']);
        server.pendingPermissions = waiting;
        server.transcript = [
            { info: { id: server.currentInputMessageId(), role: 'user' }, parts: [] },
        ];
        server.failEventStream();
        expect(String(await turn)).toContain('OpenCode event stream failed');

        server.permissionReplyGate = undefined;
        server.onPermissionReply = () => {
            if (server.permissionReplies.length === 3) server.completeTurn('done');
        };
        await session.resumeTurn();
        expect(host.permissions).toEqual(['perm_first', 'perm_first', 'perm_second']);
        await session.close();
    });

    test('a fresh session replays the whole turn', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const host = new RecordingHost();
        const session = await start(server, host);

        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });

        expect(host.texts).toEqual(['Hello, world']);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        await session.close();
    });

    test('progress survives a restart: a session given the saved progress emits only what is new', async () => {
        const server = new FakeOpenCodeServer();
        const firstHost = new RecordingHost();
        const first = await start(server, firstHost);
        dropAfterHello(server);
        await expect(first.prompt('work')).rejects.toThrow('event stream failed');
        // The host saves progress, through JSON as a store would hold it.
        const saved = JSON.parse(JSON.stringify(first.progress()));
        expect(saved).toEqual({
            sessionId: 'ses_native_1',
            inputMessageId: server.currentInputMessageId(),
            text: { part_message_1: 5 },
            startedTools: ['call_contract'],
            completedTools: [],
            finishedSteps: [],
        });

        // The engine restarts. The turn finishes while it is down.
        server.transcript = finishedTranscript(server.currentInputMessageId());
        const secondHost = new RecordingHost();
        const second = await start(server, secondHost);
        second.restoreProgress(saved);
        await expect(second.resumeTurn()).resolves.toEqual({ reason: 'stop' });

        expect(secondHost.texts).toEqual([', world']);
        expect(secondHost.ofType('tool.started')).toEqual([]);
        expect(secondHost.ofType('tool.completed')).toHaveLength(1);
        expect(secondHost.ofType('usage.updated')).toHaveLength(1);
        // Progress round trips, and a restored session that resumes again adds nothing.
        expect(second.progress().text).toEqual({ part_message_1: 12 });
        const count = secondHost.events.length;
        await second.resumeTurn();
        expect(secondHost.events.length).toBe(count);
        // The first session's server is the one the fake replaced, so only the
        // second needs closing.
        await second.close();
    });

    test('restoring progress refuses another session or another turn', async () => {
        const server = new FakeOpenCodeServer();
        const session = await start(server, new RecordingHost());
        const empty = {
            text: {},
            startedTools: [],
            completedTools: [],
            finishedSteps: [],
        };
        expect(() =>
            session.restoreProgress({ ...empty, sessionId: 'ses_other' })
        ).toThrow('belongs to session ses_other, not ses_native_1');
        server.onPrompt = () => server.completeTurn('done');
        await session.prompt('work');
        expect(() =>
            session.restoreProgress({
                ...empty,
                sessionId: 'ses_native_1',
                inputMessageId: 'msg_other',
            })
        ).toThrow('belongs to turn msg_other');
        // Progress of the turn the session is tracking is accepted.
        session.restoreProgress(session.progress());
        await session.close();
    });

    test('a failed resubscribe leaves the session failed, so a later prompt rejects at once', async () => {
        const server = new FakeOpenCodeServer();
        const session = await start(server, new RecordingHost());
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            setTimeout(() => server.failEventStream(), 5);
        };
        await expect(session.prompt('work')).rejects.toThrow(
            'OpenCode event stream failed'
        );

        server.eventStatus = 503;
        await expect(session.resumeTurn()).rejects.toThrow(
            'OpenCode event stream failed with HTTP 503'
        );
        await expect(session.prompt('next')).rejects.toThrow(
            'OpenCode event stream failed with HTTP 503'
        );

        // The stream comes back, and a later catch-up recovers the session.
        server.eventStatus = 200;
        server.transcript = finishedTranscript(server.currentInputMessageId());
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        await session.close();
    });

    test('a failed transcript read leaves the session failed, so a later prompt rejects at once', async () => {
        const server = new FakeOpenCodeServer();
        const session = await start(server, new RecordingHost());
        server.onTranscriptRead = () => {
            throw new Error('transcript unavailable');
        };
        await expect(session.resumeTurn()).rejects.toThrow('transcript unavailable');
        await expect(session.prompt('next')).rejects.toThrow('transcript unavailable');
        await session.close();
    });

    test('resuming a finished turn again reports nothing new', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const host = new RecordingHost();
        const session = await start(server, host);
        await session.resumeTurn();
        const before = host.events.length;
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        expect(host.events.length).toBe(before);
        await session.close();
    });

    test('follows a turn that is still running and adds only what is new', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    time: { created: 1 },
                },
                parts: [
                    {
                        id: 'part_message_1',
                        messageID: 'message_1',
                        type: 'text',
                        text: 'Hello',
                    },
                ],
            },
        ];
        const resumed = session.resumeTurn();
        await Bun.sleep(5);
        expect(await settled(resumed)).toBe(false);
        expect(host.texts).toEqual(['Hello']);

        server.emit('message.part.delta', {
            messageID: 'message_1',
            partID: 'part_message_1',
            field: 'text',
            delta: ', world',
        });
        server.emit('message.part.updated', {
            part: {
                id: 'finish_1',
                messageID: 'message_1',
                type: 'step-finish',
                reason: 'stop',
                tokens: { total: 3 },
            },
        });
        server.emit('session.status', { status: { type: 'idle' } });
        await expect(resumed).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Hello', ', world']);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        await session.close();
    });

    test('does not repeat a delta that the transcript already holds', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    time: { created: 1 },
                },
                parts: [
                    {
                        id: 'part_message_1',
                        messageID: 'message_1',
                        type: 'text',
                        text: 'Hello again',
                    },
                ],
            },
        ];
        // The server generated " again" before it answered the transcript request,
        // so it arrives on the stream as well as in the transcript.
        server.onTranscriptRead = () =>
            server.emit('message.part.delta', {
                messageID: 'message_1',
                partID: 'part_message_1',
                field: 'text',
                delta: ' again',
            });
        const resumed = session.resumeTurn();
        await Bun.sleep(5);
        server.emit('message.part.delta', {
            messageID: 'message_1',
            partID: 'part_message_1',
            field: 'text',
            delta: '!',
        });
        server.emit('message.part.updated', {
            part: {
                id: 'finish_1',
                messageID: 'message_1',
                type: 'step-finish',
                reason: 'stop',
            },
        });
        server.emit('session.status', { status: { type: 'idle' } });
        await resumed;
        expect(host.texts.join('')).toBe('Hello again!');
        await session.close();
    });

    test('ends as cancelled when the transcript shows an aborted message', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    error: { name: 'MessageAbortedError' },
                    time: { created: 1, completed: 2 },
                },
                parts: [],
            },
        ];
        const session = await start(server, new RecordingHost());
        await expect(session.resumeTurn()).resolves.toEqual({
            reason: 'cancelled',
        });
        await session.close();
    });

    test('fails when the transcript shows a provider error', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    error: { name: 'ProviderAuthError' },
                    time: { created: 1, completed: 2 },
                },
                parts: [],
            },
        ];
        const session = await start(server, new RecordingHost());
        await expect(session.resumeTurn()).rejects.toThrow('OpenCode session failed');
        await session.close();
    });

    test('rejects when the input message is not in the transcript', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const session = await start(server, new RecordingHost());
        await expect(
            session.resumeTurn({ inputMessageId: 'msg_stale' })
        ).rejects.toThrow('no turn to resume for message msg_stale');
        // The session stays usable: the stale id is the caller's mistake, not a failure.
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        await session.close();
    });

    test('needs a turn to resume and an open session', async () => {
        const server = new FakeOpenCodeServer();
        const session = await start(server, new RecordingHost());
        await expect(session.resumeTurn()).rejects.toThrow('no turn to resume');
        await session.close();
        await expect(session.resumeTurn()).rejects.toThrow('closed');
    });

    test('a failed resume settles its turn, so a request it was waiting on ends and the next prompt is served', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        host.unanswered.add('perm_old');
        const session = await start(server, host);
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    time: { created: 1 },
                },
                parts: [
                    {
                        id: 'part_message_1',
                        messageID: 'message_1',
                        type: 'text',
                        text: 'Hello',
                    },
                ],
            },
        ];
        // While the transcript is read, a permission request and more text arrive.
        server.onTranscriptRead = () => {
            server.emit('permission.asked', {
                id: 'perm_old',
                permission: 'external_directory',
                patterns: ['/outside/*'],
                always: [],
            });
            server.emit('message.part.delta', {
                messageID: 'message_1',
                partID: 'part_message_1',
                field: 'text',
                delta: ', world',
            });
        };
        // Storing the text that follows the transcript's fails, but only once the
        // permission request is waiting on the host.
        host.failText = ', world';
        let release!: () => void;
        host.textGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const resumed = session.resumeTurn().catch((error: Error) => error);
        for (let tries = 0; tries < 200 && host.permissions.length === 0; tries++) {
            await Bun.sleep(1);
        }
        expect(host.permissions).toEqual(['perm_old']);
        release();
        expect(String(await resumed)).toContain('host storage failed');

        // The next turn asks for a permission, which must reach the host and be answered.
        server.onTranscriptRead = undefined;
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emit('permission.asked', {
                id: 'perm_new',
                permission: 'external_directory',
                patterns: ['/outside/*'],
                always: [],
            });
        };
        server.onPermissionReply = () => server.completeTurn('approved');
        await expect(session.prompt('next')).resolves.toEqual({ reason: 'stop' });
        expect(host.permissions).toEqual(['perm_old', 'perm_new']);
        await session.close();
    });

    test('two overlapping resumes share one catch-up and deliver events once', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const host = new RecordingHost();
        const session = await start(server, host);
        let release!: () => void;
        server.transcriptGate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const first = session.resumeTurn();
        const second = session.resumeTurn();
        expect(second).toBe(first);
        release();
        await expect(first).resolves.toEqual({ reason: 'stop' });
        await expect(second).resolves.toEqual({ reason: 'stop' });

        expect(server.transcriptReads).toBe(1);
        // The session's own stream, and the one the catch-up opened.
        expect(server.eventSubscriptions).toBe(2);
        expect(host.texts).toEqual(['Hello, world']);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        await session.close();
    });

    test('closing during the transcript read ends the resume and leaves nothing running', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const host = new RecordingHost();
        const session = await start(server, host);
        let release!: () => void;
        server.transcriptGate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const resumed = session.resumeTurn();
        await Bun.sleep(5);
        expect(server.transcriptReads).toBe(1);
        const closing = session.close();
        release();
        await expect(resumed).rejects.toThrow('closed');
        await closing;

        // It began no turn: nothing was emitted, and no stream is left open.
        expect(host.events).toEqual([]);
        expect(server.openEventStreams).toBe(0);
        expect(server.eventSubscriptions).toBe(2);
        await expect(session.resumeTurn()).rejects.toThrow('closed');
        expect(server.eventSubscriptions).toBe(2);
    });

    test('a steering input sent before the drop is answered during the gap and the turn follows it', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        let prompts = 0;
        server.onPrompt = () => {
            prompts += 1;
            if (prompts > 1) return;
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'One'
            );
        };
        // Outcomes are read after the drop, because a rejects assertion on a promise
        // that is still pending would wait for it.
        const turn = session.prompt('work').catch((error: Error) => error);
        await server.prompted;
        await Bun.sleep(5);
        const { delivered } = await session.steer('more');
        const steering = delivered.catch((error: Error) => error);
        server.failEventStream();
        expect(String(await turn)).toContain('event stream failed');
        expect(await steering).toBeInstanceOf(Error);
        expect(host.texts).toEqual(['One']);

        const main = String(server.promptBodies[0]?.messageID);
        const steer = String(server.promptBodies[1]?.messageID);
        server.transcript = [
            { info: { id: main, role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: main,
                    finish: 'tool-calls',
                    time: { created: 1, completed: 2 },
                },
                parts: [
                    {
                        id: 'part_message_1',
                        messageID: 'message_1',
                        type: 'text',
                        text: 'One',
                    },
                ],
            },
            // The next user message is the steering input, not another turn.
            { info: { id: steer, role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_2',
                    role: 'assistant',
                    parentID: steer,
                    finish: 'stop',
                    time: { created: 3, completed: 4 },
                },
                parts: [
                    {
                        id: 'part_message_2',
                        messageID: 'message_2',
                        type: 'text',
                        text: 'Two',
                    },
                ],
            },
        ];
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['One', 'Two']);
        await session.close();
    });

    test('the turn is not finished while its last steering input is unanswered', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        let prompts = 0;
        server.onPrompt = () => {
            prompts += 1;
            if (prompts > 1) return;
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'One'
            );
        };
        const turn = session.prompt('work').catch((error: Error) => error);
        await server.prompted;
        await Bun.sleep(5);
        const { delivered } = await session.steer('more');
        const steering = delivered.catch((error: Error) => error);
        server.failEventStream();
        expect(String(await turn)).toContain('event stream failed');
        expect(await steering).toBeInstanceOf(Error);

        const main = String(server.promptBodies[0]?.messageID);
        const steer = String(server.promptBodies[1]?.messageID);
        // The first answer finished, but the steering input after it has no answer yet.
        server.transcript = [
            { info: { id: main, role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: main,
                    finish: 'stop',
                    time: { created: 1, completed: 2 },
                },
                parts: [
                    {
                        id: 'part_message_1',
                        messageID: 'message_1',
                        type: 'text',
                        text: 'One',
                    },
                ],
            },
            { info: { id: steer, role: 'user' }, parts: [] },
        ];
        const resumed = session.resumeTurn();
        await Bun.sleep(5);
        expect(await settled(resumed)).toBe(false);

        server.emitAssistantText('message_2', steer, 'Two');
        server.emit('message.part.updated', {
            part: {
                id: 'finish_2',
                messageID: 'message_2',
                type: 'step-finish',
                reason: 'stop',
            },
        });
        server.emit('session.status', { status: { type: 'idle' } });
        await expect(resumed).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['One', 'Two']);
        await session.close();
    });

    test('a retry after a failed resume does not repeat tool or usage events, and progress shows what was emitted', async () => {
        const server = new FakeOpenCodeServer();
        server.transcript = finishedTranscript('msg_input_1');
        const host = new RecordingHost();
        const session = await start(server, host);
        // Text and the tool call are stored, then storing the usage fails.
        host.failOnce.add('usage.updated');
        await expect(session.resumeTurn()).rejects.toThrow('host storage failed');
        expect(host.texts).toEqual(['Hello, world']);
        expect(host.ofType('tool.started')).toHaveLength(1);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toEqual([]);
        expect(session.progress()).toEqual({
            sessionId: 'ses_native_1',
            inputMessageId: 'msg_input_1',
            text: { part_message_1: 12 },
            startedTools: ['call_contract'],
            completedTools: ['call_contract'],
            finishedSteps: [],
        });

        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Hello, world']);
        expect(host.ofType('tool.started')).toHaveLength(1);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        expect(session.progress().finishedSteps).toEqual(['finish_1']);
        await session.close();
    });
});

/** Lets pending promise callbacks run while fake timers hold every timer. */
async function drain(rounds = 200): Promise<void> {
    for (let round = 0; round < rounds; round += 1) await Promise.resolve();
}

describe('OpenCode quiet event stream', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test('a stream that stays open but goes quiet mid-turn is caught up from the transcript', async () => {
        jest.useFakeTimers();
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'Hello'
            );
            server.emit('message.part.updated', { part: contractToolPart('running') });
            // The stream stays open, and nothing more arrives on it.
        };
        const turn = session.prompt('work');
        await drain();
        expect(host.texts).toEqual(['Hello']);
        server.transcript = finishedTranscript(server.currentInputMessageId());

        jest.advanceTimersByTime(50_000);
        await drain();
        expect(server.eventSubscriptions).toBe(1);
        jest.advanceTimersByTime(20_000);
        await expect(turn).resolves.toEqual({ reason: 'stop' });

        expect(server.eventSubscriptions).toBe(2);
        expect(server.openEventStreams).toBe(1);
        expect(host.texts).toEqual(['Hello', ', world']);
        expect(host.ofType('tool.started')).toHaveLength(1);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        await session.close();
    });

    test('a turn whose stream goes quiet twice is caught up twice', async () => {
        jest.useFakeTimers();
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'Hello'
            );
        };
        const turn = session.prompt('work');
        await drain();
        // The answer is still being written.
        server.transcript = finishedTranscript(
            server.currentInputMessageId(),
            'Hello, wor'
        ).map((message) =>
            message.info.role === 'assistant'
                ? { ...message, info: { ...message.info, time: { created: 1 } } }
                : message
        );
        jest.advanceTimersByTime(70_000);
        await drain();
        expect(server.eventSubscriptions).toBe(2);
        expect(host.texts).toEqual(['Hello', ', wor']);

        server.transcript = finishedTranscript(server.currentInputMessageId());
        jest.advanceTimersByTime(70_000);
        await expect(turn).resolves.toEqual({ reason: 'stop' });
        expect(server.eventSubscriptions).toBe(3);
        expect(host.texts).toEqual(['Hello', ', wor', 'ld']);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        await session.close();
    });

    test('heartbeats keep a long turn on its stream', async () => {
        jest.useFakeTimers();
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'One'
            );
        };
        const turn = session.prompt('work');
        await drain();
        for (let beat = 0; beat < 20; beat += 1) {
            jest.advanceTimersByTime(10_000);
            server.emit('server.heartbeat', {});
            await drain();
        }
        expect(server.eventSubscriptions).toBe(1);
        expect(server.transcriptReads).toBe(0);
        server.emit('session.status', { status: { type: 'idle' } });
        await expect(turn).resolves.toEqual({ reason: 'completed' });
        await session.close();
    });

    test('a quiet stream with no turn in flight starts no catch-up', async () => {
        jest.useFakeTimers();
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        jest.advanceTimersByTime(10 * 60_000);
        await drain();
        expect(server.eventSubscriptions).toBe(1);
        expect(server.transcriptReads).toBe(0);
        expect(host.events).toEqual([]);
        await session.close();
    });

    test('a turn that completes with text that never streamed ends with its final message', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.transcript = finishedTranscript(
                server.currentInputMessageId(),
                'The final report'
            );
            server.emit('session.status', { status: { type: 'busy' } });
            server.emit('message.updated', {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: server.currentInputMessageId(),
                },
            });
            server.emit('session.status', { status: { type: 'idle' } });
        };
        await expect(session.prompt('work')).resolves.toEqual({ reason: 'stop' });
        expect(host.ofType('output.text').at(-1)?.data).toEqual({
            id: 'output_message_1',
            text: 'The final report',
        });
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toHaveLength(1);
        await session.close();
    });

    test('a completion after text streamed in part emits only the rest', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.transcript = finishedTranscript(server.currentInputMessageId());
            server.emit('session.status', { status: { type: 'busy' } });
            server.emitAssistantText(
                'message_1',
                server.currentInputMessageId(),
                'Hello'
            );
            server.emit('message.part.updated', {
                part: { ...contractToolPart('completed'), id: 'tool_part_1' },
            });
            server.emit('session.status', { status: { type: 'idle' } });
        };
        await expect(session.prompt('work')).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Hello', ', world']);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(server.transcriptReads).toBe(1);
        await session.close();
    });

    test('a recovered failed turn reports the provider error', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.transcript = [
            { info: { id: 'msg_input_1', role: 'user' }, parts: [] },
            {
                info: {
                    id: 'message_1',
                    role: 'assistant',
                    parentID: 'msg_input_1',
                    time: { created: 1 },
                    error: {
                        name: 'APIError',
                        data: { message: 'Rate limit exceeded' },
                    },
                },
                parts: [],
            },
        ];
        await expect(session.resumeTurn()).rejects.toThrow(
            'OpenCode session failed: APIError: Rate limit exceeded'
        );
        await session.close();
    });
});

/** A turn OpenCode compacted once: it answered, summarized, and went on answering. */
function compactedTranscript(input: string) {
    const finished = { finish: 'stop', time: { created: 1, completed: 2 } };
    const step = (messageID: string) => ({
        id: `finish_${messageID}`,
        messageID,
        type: 'step-finish',
        reason: 'stop',
        tokens: { total: 3, input: 2, output: 1 },
        cost: 0.001,
    });
    const text = (messageID: string, value: string, synthetic = false) => ({
        id: `part_${messageID}`,
        messageID,
        type: 'text',
        text: value,
        ...(synthetic ? { synthetic } : {}),
    });
    return [
        { info: { id: input, role: 'user' }, parts: [] },
        {
            info: {
                id: 'message_1',
                role: 'assistant',
                parentID: input,
                finish: 'tool-calls',
            },
            parts: [text('message_1', 'Before'), step('message_1')],
        },
        {
            info: { id: 'compact_1', role: 'user' },
            parts: [
                {
                    id: 'part_compact_1',
                    messageID: 'compact_1',
                    type: 'compaction',
                    auto: true,
                },
            ],
        },
        {
            info: {
                id: 'summary_1',
                role: 'assistant',
                parentID: 'compact_1',
                summary: true,
                ...finished,
            },
            parts: [text('summary_1', 'Summary of the session'), step('summary_1')],
        },
        {
            info: { id: 'continue_1', role: 'user' },
            parts: [text('continue_1', 'Continue if you have next steps', true)],
        },
        {
            info: {
                id: 'message_2',
                role: 'assistant',
                parentID: 'continue_1',
                ...finished,
            },
            parts: [
                text('message_2', 'After'),
                {
                    ...contractToolPart('completed'),
                    id: 'tool_part_2',
                    messageID: 'message_2',
                },
                step('message_2'),
            ],
        },
    ];
}

/** Streams the messages of `transcript` after its first, as OpenCode reports them live. */
function stream(
    server: FakeOpenCodeServer,
    transcript: FakeOpenCodeServer['transcript'],
    through = transcript.length
) {
    for (const message of transcript.slice(1, through)) {
        server.emit('message.updated', { info: message.info });
        for (const part of message.parts) server.emit('message.part.updated', { part });
    }
}

describe('OpenCode context compaction', () => {
    test('a turn OpenCode compacts keeps reporting what follows, without the summary', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.transcript = compactedTranscript(server.currentInputMessageId());
            server.emit('session.status', { status: { type: 'busy' } });
            stream(server, server.transcript);
            server.emit('session.status', { status: { type: 'idle' } });
        };
        await expect(session.prompt('work')).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Before', 'After']);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        // The summary costs tokens like any other step.
        expect(host.ofType('usage.updated')).toHaveLength(3);
        await session.close();
    });

    test('a turn whose stream drops before the compaction is caught up through it', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            stream(server, compactedTranscript(server.currentInputMessageId()), 2);
            setTimeout(() => server.failEventStream(), 5);
        };
        await expect(session.prompt('work')).rejects.toThrow(
            'OpenCode event stream failed'
        );
        expect(host.texts).toEqual(['Before']);
        server.transcript = compactedTranscript(server.currentInputMessageId());
        await expect(session.resumeTurn()).resolves.toEqual({ reason: 'stop' });
        expect(host.texts).toEqual(['Before', 'After']);
        expect(host.ofType('tool.completed')).toHaveLength(1);
        expect(host.ofType('usage.updated')).toHaveLength(3);
        await session.close();
    });

    test('a late update to an input of an earlier turn does not join the turn running now', async () => {
        const server = new FakeOpenCodeServer();
        const host = new RecordingHost();
        const session = await start(server, host);
        server.onPrompt = () => server.completeTurn('First');
        await session.prompt('first');
        const first = server.currentInputMessageId();
        server.onPrompt = () => {
            server.emit('session.status', { status: { type: 'busy' } });
            server.emit('message.updated', { info: { id: first, role: 'user' } });
            server.emitAssistantText('late_1', first, 'Stale');
            server.completeTurn('Second');
        };
        await session.prompt('second');
        expect(host.texts).toEqual(['First', 'Second']);
        await session.close();
    });
});
