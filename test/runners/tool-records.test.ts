import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { ClaudeCodeEventAdapter } from '../../src/runners/claude-code/events.js';
import { OpenCodeChildren } from '../../src/runners/opencode/children.js';
import { OpenCodeEventAdapter } from '../../src/runners/opencode/events.js';
import { OpenCodeServer } from '../../src/runners/opencode/server.js';
import { OpenCodeV2Events } from '../../src/runners/opencode/v2.js';
import { PiEventAdapter } from '../../src/runners/pi/events.js';
import { ToolRecords } from '../../src/runners/records.js';
import type { RunnerToolRecord } from '../../src/runners/session.js';
import type { WorkbenchEventDraft } from '../../src/runs/events.js';

class NativeSequence {
    private readonly records: ToolRecords | undefined;
    private readonly root: OpenCodeEventAdapter;
    private readonly children: OpenCodeChildren;
    private readonly v2: OpenCodeV2Events;
    private readonly claude: ClaudeCodeEventAdapter;
    private readonly pi: PiEventAdapter;
    readonly captured: RunnerToolRecord[] = [];
    readonly portable: WorkbenchEventDraft[] = [];

    constructor(
        private readonly runner: string,
        recording: boolean
    ) {
        this.records = ToolRecords.create(
            recording
                ? {
                      recordTool: (call) => void this.captured.push(call),
                  }
                : {},
            ['planted-secret-value']
        );
        this.root = new OpenCodeEventAdapter(this.records);
        this.v2 = new OpenCodeV2Events(recording);
        this.claude = new ClaudeCodeEventAdapter(
            this.records ? { records: this.records } : {}
        );
        this.pi = new PiEventAdapter(this.records);
        const server = new OpenCodeServer({
            workspaceDirectory: '/workspace',
            password: () => 'test-password',
            startupTimeoutMs: 100,
            launch: () => {
                throw new Error('No native process');
            },
            fetch: async () => {
                throw new Error('No network');
            },
        });
        this.children = new OpenCodeChildren(server, () => 'ses_root', this.records);
    }

    async replay(): Promise<void> {
        const value: unknown = JSON.parse(
            await readFile(
                new URL(
                    `../fixtures/tool-records/${this.runner}.json`,
                    import.meta.url
                ),
                'utf8'
            )
        );
        if (
            !value ||
            typeof value !== 'object' ||
            !('events' in value) ||
            !Array.isArray(value.events)
        )
            throw new Error('Invalid native sequence');
        for (const event of value.events) {
            if (this.runner.startsWith('pi-'))
                this.portable.push(...this.pi.consume(event).events);
            else if (this.runner.startsWith('claude-code-'))
                this.portable.push(...this.claude.consume(event).events);
            else {
                const events =
                    this.runner === 'opencode-2.2.2' ? this.v2.consume(event) : [event];
                for (const update of events) this.part(update);
            }
            await Promise.resolve();
        }
    }

    private part(value: unknown): void {
        if (
            !value ||
            typeof value !== 'object' ||
            !('type' in value) ||
            value.type !== 'message.part.updated' ||
            !('properties' in value)
        )
            return;
        const properties = value.properties;
        if (
            !properties ||
            typeof properties !== 'object' ||
            !('part' in properties) ||
            !('sessionID' in properties)
        )
            return;
        const session = properties.sessionID;
        if (session === 'ses_child') {
            this.portable.push(
                ...this.children.consume(
                    'message.part.updated',
                    Object.fromEntries(Object.entries(properties)),
                    session
                )
            );
        } else {
            const part = properties.part;
            const type =
                part &&
                typeof part === 'object' &&
                'type' in part &&
                typeof part.type === 'string'
                    ? part.type.replaceAll('-', '_')
                    : 'unknown';
            this.portable.push(
                ...this.root.consume({
                    type: type === 'tool' ? 'tool_use' : type,
                    sessionID: session,
                    part: properties.part,
                }).events
            );
        }
    }
}

describe('native tool record sequences', () => {
    test('Claude Code tool durations use the units the native result declares', async () => {
        for (const result of [
            { durationMs: 12 },
            { totalDurationMs: 12 },
            { durationSeconds: 0.012 },
        ]) {
            const calls: RunnerToolRecord[] = [];
            const records = ToolRecords.create({
                recordTool: (call) => void calls.push(call),
            });
            const adapter = new ClaudeCodeEventAdapter(records ? { records } : {});
            adapter.consume({
                type: 'assistant',
                message: {
                    content: [
                        {
                            type: 'tool_use',
                            id: 'duration',
                            name: 'WebSearch',
                            input: { query: 'example' },
                        },
                    ],
                },
            });
            adapter.consume({
                type: 'user',
                message: {
                    content: [
                        {
                            type: 'tool_result',
                            tool_use_id: 'duration',
                            content: 'result',
                        },
                    ],
                },
                tool_use_result: result,
            });
            await Promise.resolve();
            expect(calls[0]?.duration_ms).toBe(12);
        }
    });

    test('a detached call records its later finished result once without duplicating portable events', async () => {
        const calls: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void calls.push(call),
        });
        const adapter = new ClaudeCodeEventAdapter(records ? { records } : {});
        adapter.consume({
            type: 'assistant',
            message: {
                content: [
                    {
                        type: 'tool_use',
                        id: 'fetch',
                        name: 'WebFetch',
                        input: { url: 'https://example.invalid' },
                    },
                ],
            },
        });
        const message = {
            type: 'user',
            message: {
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'fetch',
                        content: 'stepped aside',
                    },
                ],
            },
            tool_use_result: { detachedToolCall: true },
        };
        const first = adapter.consume(message);
        await Promise.resolve();
        expect(calls).toEqual([]);
        const finished = {
            ...message,
            message: {
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'fetch',
                        content: 'finished page',
                    },
                ],
            },
            tool_use_result: { durationMs: 23, result: 'finished page' },
        };
        expect(adapter.consume(finished).events).toEqual([]);
        adapter.consume(finished);
        await Promise.resolve();
        expect(
            first.events.filter((event) => event.type === 'tool.completed')
        ).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.duration_ms).toBe(23);
        expect(calls[0]?.input).toContain('example.invalid');
        expect(calls[0]?.output).toContain('finished page');
    });

    test('Pi 1.5.0 uses the reported duration, not an observed wall-clock interval', async () => {
        const calls: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void calls.push(call),
        });
        const adapter = new PiEventAdapter(records);
        adapter.consume({
            type: 'tool_execution_start',
            toolCallId: 'nested',
            toolName: 'read',
            args: { path: 'example.txt' },
            parentToolCallId: 'codemode',
        });
        adapter.consume({
            type: 'tool_execution_end',
            toolCallId: 'nested',
            toolName: 'read',
            parentToolCallId: 'codemode',
            durationMs: 12.5,
            result: { content: [{ type: 'text', text: 'contents' }], details: {} },
            isError: false,
        });
        await Promise.resolve();
        expect(calls).toEqual([
            {
                id: 'nested',
                name: 'read',
                input: '{"path":"example.txt"}',
                output: '{"content":[{"type":"text","text":"contents"}],"details":{}}',
                duration_ms: 12.5,
                failed: false,
            },
        ]);
    });

    test('replayed native calls produce portable events without diagnostic backfill', async () => {
        const calls: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void calls.push(call),
        });
        const pi = new PiEventAdapter(records);
        pi.consume(
            {
                type: 'tool_execution_start',
                toolCallId: 'old',
                toolName: 'read',
                args: { path: 'old.txt' },
            },
            false
        );
        const result = pi.consume(
            {
                type: 'tool_execution_end',
                toolCallId: 'old',
                toolName: 'read',
                result: { content: [{ type: 'text', text: 'old content' }] },
                isError: false,
            },
            false
        );
        const claude = new ClaudeCodeEventAdapter(records ? { records } : {});
        claude.consume(
            {
                type: 'assistant',
                message: {
                    content: [
                        {
                            type: 'tool_use',
                            id: 'old',
                            name: 'Read',
                            input: { file_path: 'old.txt' },
                        },
                    ],
                },
            },
            true,
            false
        );
        claude.consume(
            {
                type: 'user',
                message: {
                    content: [
                        {
                            type: 'tool_result',
                            tool_use_id: 'old',
                            content: 'old content',
                        },
                    ],
                },
            },
            true,
            false
        );
        const opencode = new OpenCodeEventAdapter(records);
        opencode.consume(
            {
                type: 'tool_use',
                part: {
                    callID: 'old',
                    tool: 'read',
                    state: {
                        status: 'completed',
                        input: { filePath: 'old.txt' },
                        output: 'old content',
                    },
                },
            },
            false
        );
        await Promise.resolve();
        expect(calls).toEqual([]);
        expect(result.events.map((event) => event.type)).toEqual(['tool.completed']);
    });

    test('keeps the exit code and duration a newer Pi reports', async () => {
        const calls: RunnerToolRecord[] = [];
        const adapter = new PiEventAdapter(
            ToolRecords.create({ recordTool: (call) => void calls.push(call) })
        );
        adapter.consume({
            type: 'tool_execution_end',
            toolCallId: 'shell',
            toolName: 'bash',
            result: {
                content: [{ type: 'text', text: 'No such file' }],
                structuredContent: { output: 'No such file', exit_code: 1 },
            },
            isError: true,
            durationMs: 3,
        });
        await Promise.resolve();
        expect(calls).toMatchObject([{ failed: true, exit_code: 1, duration_ms: 3 }]);
    });

    test('interrupted native calls have no record but keep their portable failure', async () => {
        const calls: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void calls.push(call),
        });
        const adapter = new OpenCodeEventAdapter(records);
        const result = adapter.consume({
            type: 'tool_use',
            part: {
                callID: 'interrupted',
                tool: 'shell',
                state: {
                    status: 'error',
                    input: { command: 'sleep 60' },
                    error: { type: 'aborted', message: 'Interrupted' },
                    metadata: { interrupted: true },
                },
            },
        });
        await Promise.resolve();
        expect(calls).toEqual([]);
        expect(result.events.map((event) => event.type)).toEqual([
            'tool.started',
            'tool.completed',
        ]);
    });

    for (const runner of [
        'opencode-1.18.26',
        'opencode-2.2.2',
        'claude-code-2.1.318',
        'pi-0.84.3',
    ]) {
        test(`${runner} records only finished calls without changing portable events`, async () => {
            const plain = new NativeSequence(runner, false);
            const recording = new NativeSequence(runner, true);
            await plain.replay();
            await recording.replay();
            expect(recording.portable).toEqual(plain.portable);
            expect(plain.captured).toEqual([]);
            const calls = recording.captured;
            expect(calls.map((call) => call.id)).toEqual(
                runner.startsWith('pi-')
                    ? ['read', 'shell', 'mcp', 'edit', 'failure']
                    : [
                          'read',
                          'shell',
                          'denied',
                          runner.startsWith('opencode-') ? 'ses_child:mcp' : 'mcp',
                          'edit',
                          'failure',
                      ]
            );
            const shell = calls.find((call) => call.id === 'shell');
            expect(shell?.input).toContain('printf');
            expect(shell?.runner_truncated).toBe(true);
            expect(calls[0]?.output).toContain('file content');
            expect(calls.find((call) => call.id === 'failure')?.failed).toBe(true);
            if (!runner.startsWith('pi-')) {
                expect(calls.find((call) => call.id === 'denied')?.failed).toBe(true);
                expect(
                    calls.find((call) => call.name.includes('mcp'))?.native_session_id
                ).toBe(runner.startsWith('opencode-') ? 'ses_child' : 'child');
            }
            if (runner.startsWith('opencode-')) {
                expect(shell?.exit_code).toBe(0);
                expect(shell?.duration_ms).toBe(runner === 'opencode-2.2.2' ? 17 : 20);
                expect(shell?.finished_at).toBe('1970-01-01T00:00:00.120Z');
            } else {
                expect(shell?.exit_code).toBeUndefined();
                expect(shell?.duration_ms).toBeUndefined();
                expect(shell?.finished_at).toBe(
                    runner.startsWith('claude-code-')
                        ? '2026-01-01T00:00:00.120Z'
                        : undefined
                );
            }
            const text = JSON.stringify(calls);
            expect(text).not.toContain('planted-secret-value');
            expect(text).not.toContain('planted-');
            expect(text).not.toContain('REASONING_NOT_RECORDED');
            expect(text).not.toContain('COMPACTION_NOT_RECORDED');
            for (const call of calls)
                expect(
                    recording.portable.some(
                        (event) =>
                            event.type === 'tool.completed' && event.data.id === call.id
                    )
                ).toBe(true);
        });
    }
});
