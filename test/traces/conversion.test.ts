import { describe, expect, test } from 'bun:test';
import { ClaudeCodeTrace } from '@pompeii-labs/workbench/runners/claude-code/trace';
import { OpenCodeTrace } from '@pompeii-labs/workbench/runners/opencode/trace';
import { PiTrace } from '@pompeii-labs/workbench/runners/pi/trace';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { RunnerInvocation } from '../../src/types.js';

const fixtures = `${import.meta.dir}/../fixtures/traces`;
const invocation: RunnerInvocation = { command: [], cwd: '/workspace', env: {} };
const request = {
    sessionId: 'session_test',
    directory: '/native',
    invocation,
    secrets: [],
};

class RemoteRuntime {
    readonly commands: RunnerInvocation[] = [];
    constructor(
        private readonly source: string,
        private readonly code = 0
    ) {}
    async execute(command: RunnerInvocation) {
        this.commands.push(command);
        return { code: this.code, stdout: this.source, stderr: 'private diagnostic' };
    }
}

describe('native traces', () => {
    for (const [runner, adapter, file] of [
        ['opencode', new OpenCodeTrace(), 'opencode.json'],
        ['claude-code', new ClaudeCodeTrace(), 'claude.jsonl'],
        ['pi', new PiTrace(), 'pi.jsonl'],
    ] as const) {
        test(`${runner} converts a native record and preserves its bytes through a diskless remote runtime`, async () => {
            const source = await Bun.file(`${fixtures}/${file}`).text();
            const runtime = new RemoteRuntime(source);
            const result = await adapter.collect(runtime, request);
            const schema = await Bun.file(
                `${import.meta.dir}/../../schemas/traces/v1/trace.schema.json`
            ).json();
            const validate = new Ajv2020({ allErrors: true }).compile(schema);
            expect(validate(result.trace), JSON.stringify(validate.errors)).toBe(true);
            expect(result.native.bytes).toEqual(new TextEncoder().encode(source));
            expect(result.trace.runner).toBe(runner);
            expect(
                result.trace.messages.some((message) => message.role === 'user')
            ).toBe(true);
            expect(
                result.trace.messages.some((message) => message.usage?.input === 10)
            ).toBe(true);
            expect(result.trace.tools[0]?.input).toEqual({ command: 'printf hello' });
            expect(result.trace.tools[0]?.output).toBeDefined();
            expect(runtime.commands).toHaveLength(1);
        });

        test(`${runner} fails clearly without a native record`, async () => {
            await expect(
                adapter.collect(new RemoteRuntime('', 1), request)
            ).rejects.toThrow(`${runner} native session record is unavailable`);
            await expect(
                adapter.collect(new RemoteRuntime(''), request)
            ).rejects.toThrow(`${runner} native session record is unavailable`);
        });

        test(`${runner} redacts injected values in trace and native bytes`, async () => {
            const source = (await Bun.file(`${fixtures}/${file}`).text()).replaceAll(
                'hello',
                'injected-secret-value'
            );
            const result = await adapter.collect(new RemoteRuntime(source), {
                ...request,
                secrets: ['injected-secret-value'],
            });
            expect(JSON.stringify(result.trace)).not.toContain('injected-secret-value');
            expect(new TextDecoder().decode(result.native.bytes)).not.toContain(
                'injected-secret-value'
            );
            expect(new TextDecoder().decode(result.native.bytes)).toContain(
                '[REDACTED]'
            );
        });

        test(`${runner} rejects corrupt, mismatched, and metadata-only records without quoting native text`, async () => {
            const source = await Bun.file(`${fixtures}/${file}`).text();
            for (const invalid of [
                'private native text {',
                source.replaceAll('session_test', 'other_session'),
                runner === 'opencode'
                    ? '{"info":{"id":"session_test"},"messages":[]}'
                    : '{"type":"session","id":"session_test"}\n',
            ]) {
                await expect(
                    adapter.collect(new RemoteRuntime(invalid), request)
                ).rejects.toThrow(
                    `${runner} native session record is invalid or incomplete`
                );
            }
        });

        test(`${runner} redacts escaped and overlapping secrets without changing trace field names`, async () => {
            const secret = 'hello"\\\nprivate';
            const source = (await Bun.file(`${fixtures}/${file}`).text()).replaceAll(
                'hello',
                JSON.stringify(secret).slice(1, -1)
            );
            const result = await adapter.collect(new RemoteRuntime(source), {
                ...request,
                secrets: [secret, 'hello', 'input'],
            });
            const native = new TextDecoder().decode(result.native.bytes);
            expect(native).not.toContain(JSON.stringify(secret).slice(1, -1));
            expect(JSON.stringify(result.trace)).not.toContain('private');
            expect(result.trace.tools[0]?.input).toEqual({
                command: 'printf [REDACTED]',
            });
        });

        test(`${runner} scrubs tool targets using the event policy`, async () => {
            const source = (await Bun.file(`${fixtures}/${file}`).text()).replaceAll(
                'printf hello',
                'printf hello --token short-secret'
            );
            const result = await adapter.collect(new RemoteRuntime(source), request);
            expect(result.trace.tools[0]?.target).toContain('[REDACTED]');
            expect(result.trace.tools[0]?.target).not.toContain('short-secret');
            expect(result.trace.tools[0]?.input).toEqual({
                command: 'printf hello --token short-secret',
            });
        });
    }

    test('missing identifies absent fields without fabricating zeros or message-clock durations', async () => {
        const source = await Bun.file(`${fixtures}/pi.jsonl`).text();
        const result = await new PiTrace().collect(new RemoteRuntime(source), request);
        expect(result.trace.runner_version).toBeUndefined();
        expect(result.trace.tools[0]?.exit_code).toBeUndefined();
        expect(result.trace.tools[0]?.duration_ms).toBe(50);
        expect(result.trace.missing).toEqual([
            '/runner_version',
            '/file_changes',
            '/messages/1/usage/reasoning',
            '/tools/0/exit_code',
        ]);
        const without = await new PiTrace().collect(
            new RemoteRuntime(source.replace('"durationMs":50,', '')),
            request
        );
        expect(without.trace.tools[0]?.duration_ms).toBeUndefined();
        expect(without.trace.missing).toContain('/tools/0/duration_ms');
    });

    test('OpenCode version 1 exports retain tool timing, exit codes, and patches', async () => {
        const source = JSON.stringify({
            info: { id: request.sessionId, version: '1.17.11' },
            messages: [
                {
                    info: {
                        id: 'message_test',
                        role: 'assistant',
                        modelID: 'test-model',
                    },
                    parts: [
                        { type: 'text', text: 'hello' },
                        {
                            type: 'tool',
                            callID: 'call_test',
                            tool: 'bash',
                            state: {
                                input: { command: 'printf hello' },
                                output: 'hello',
                                metadata: { exit: 2 },
                                time: { start: 100, end: 125 },
                            },
                        },
                        { type: 'patch', files: ['result.txt'] },
                    ],
                },
            ],
        });
        const result = await new OpenCodeTrace().collect(
            new RemoteRuntime(source),
            request
        );
        expect(result.trace.tools[0]).toEqual({
            id: 'call_test',
            name: 'bash',
            input: { command: 'printf hello' },
            output: 'hello',
            exit_code: 2,
            duration_ms: 25,
            target: 'printf hello',
        });
        expect(result.trace.file_changes).toEqual([{ path: 'result.txt' }]);
        expect(result.trace.missing).toContain('/messages/0/usage');
    });

    for (const runner of ['opencode', 'claude-code', 'pi']) {
        test(`${runner} trace import bundles with no node imports`, async () => {
            const result = await Bun.build({
                entrypoints: [
                    `${import.meta.dir}/../../src/runners/${runner}/trace.ts`,
                ],
                target: 'browser',
            });
            expect(result.success).toBe(true);
            const bundle = await result.outputs[0]?.text();
            expect(bundle).toBeDefined();
            expect(bundle).not.toMatch(/(?:from|import\(|require\()\s*["']node:/u);
        });
    }
});
