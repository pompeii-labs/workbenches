import { describe, expect, spyOn, test } from 'bun:test';
import { ToolRecords } from '../src/runners/records.js';
import type { RunnerToolRecord } from '../src/runners/session.js';
import { WorkerOutcomeRedaction } from '../src/workers/redaction.js';

describe('tool records', () => {
    test('does not construct redaction without a recorder', () => {
        const redaction = spyOn(WorkerOutcomeRedaction.prototype, 'text');
        const secrets = {
            [Symbol.iterator](): Iterator<string> {
                throw new Error('must not read secrets');
            },
        };
        expect(ToolRecords.create({}, secrets)).toBeUndefined();
        expect(redaction).not.toHaveBeenCalled();
        redaction.mockRestore();
    });

    test('redacts complete input and output before shortening either', async () => {
        const captured: RunnerToolRecord[] = [];
        const secret = 'planted-"secret\\value';
        const records = ToolRecords.create(
            { recordTool: (record) => void captured.push(record) },
            [secret]
        );
        const output = `${'a'.repeat(131053)}${secret}${'z'.repeat(140000)}`;
        records?.start('call', { [secret]: [secret, JSON.stringify({ secret })] });
        records?.complete({
            id: 'call',
            name: 'read',
            output,
            failed: false,
        });
        await Promise.resolve();
        const text = JSON.stringify(captured);
        expect(text).not.toContain('planted-');
        expect(captured[0]?.output_original_bytes).toBe(Buffer.byteLength(output));
        expect(Buffer.byteLength(captured[0]?.output ?? '')).toBeLessThanOrEqual(
            256 * 1024
        );
        expect(captured[0]?.output?.startsWith('aaa')).toBe(true);
        expect(captured[0]?.output?.endsWith('zzz')).toBe(true);
    });

    test('redacts the credentials in an environment and leaves ordinary values readable', async () => {
        const captured: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (record) => void captured.push(record),
        });
        const ordinary = {
            PWD: '/workspace',
            HOME: '/home/example',
            PATH: '/usr/local/bin:/usr/bin',
            NODE_ENV: 'production',
            LANG: 'en_US.UTF-8',
            SERVICE_URL: 'https://api.example.com/v1',
        };
        const secret = {
            MODEL_API_KEY: 'plainwords',
            DATABASE: 'postgres://app:hunter22@db.example.com/app',
            SESSION: 'q8Zk2LxP0vTn5RbWm7Yc',
            DECLARED_SETTING: 'declared value',
        };
        records?.addEnvironment({ ...ordinary, ...secret }, { DECLARED_SETTING: {} });
        records?.complete({
            id: 'env',
            name: 'shell',
            output: Object.values({ ...ordinary, ...secret }).join('\n'),
            failed: false,
        });
        await Promise.resolve();
        for (const value of Object.values(ordinary))
            expect(captured[0]?.output).toContain(value);
        for (const value of Object.values(secret))
            expect(captured[0]?.output).not.toContain(value);
    });

    test('bounds UTF-8 text and replaces binary data with type and size', async () => {
        const captured: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (record) => void captured.push(record),
        });
        records?.complete({
            id: 'under',
            name: 'mcp',
            input: 'a'.repeat(262143),
            output: 'é'.repeat(131073),
            failed: false,
        });
        await Promise.resolve();
        records?.complete({
            id: 'binary',
            name: 'read',
            output: [
                { type: 'image', mimeType: 'image/png', data: 'YWJjZA==' },
                {
                    type: 'file',
                    mime: 'application/pdf',
                    uri: 'data:application/pdf;base64,YWJjZA==',
                },
                {
                    type: 'image',
                    source: {
                        type: 'base64',
                        media_type: 'image/jpeg',
                        data: 'YWJjZA==',
                    },
                },
                {
                    type: 'resource',
                    resource: {
                        mimeType: 'application/octet-stream',
                        blob: 'YWJjZA==',
                    },
                },
                new Uint8Array([1, 2, 3, 4]),
            ],
            failed: false,
        });
        await Promise.resolve();
        expect(captured[0]?.input_original_bytes).toBeUndefined();
        expect(captured[0]?.input?.length).toBe(262143);
        expect(captured[0]?.output_original_bytes).toBe(262146);
        expect(Buffer.byteLength(captured[0]?.output ?? '')).toBeLessThanOrEqual(
            262144
        );
        expect(captured[0]?.output).not.toContain('\uFFFD');
        expect(captured[1]?.output).not.toContain('YWJjZA');
        expect(captured[1]?.output).toContain('image/png');
        expect(captured[1]?.output).toContain('"bytes":4');
    });

    test('a throwing or pending recorder does not block subsequent activity', async () => {
        for (const record of [
            () => {
                throw new Error('recorder failed');
            },
            () => new Promise<void>(() => {}),
        ]) {
            let count = 0;
            const records = ToolRecords.create({
                recordTool: () => {
                    count++;
                    return record();
                },
            });
            records?.complete({ id: 'a', name: 'bash', failed: true });
            await Promise.resolve();
            records?.complete({ id: 'b', name: 'read', failed: false });
            await Promise.resolve();
            expect(count).toBe(2);
        }
    });

    test('loads injected credential values and fails closed if they cannot be read', async () => {
        for (const readable of [true, false]) {
            const captured: RunnerToolRecord[] = [];
            const records = ToolRecords.create({
                recordTool: (call) => void captured.push(call),
            });
            const secret = 'stored-"credential\\value';
            await records?.loadSecrets(async () => {
                if (!readable) throw new Error('Credential source unavailable');
                return JSON.stringify({ provider: { key: secret } });
            });
            records?.complete({
                id: 'stored',
                name: 'read',
                input: secret,
                output: JSON.stringify({ secret }),
                failed: false,
            });
            await Promise.resolve();
            expect(JSON.stringify(captured)).not.toContain('stored-');
            expect(captured.length).toBe(readable ? 1 : 0);
        }
    });

    test('redacts patterns in keys, file contents, and complete text before bounds', async () => {
        const captured: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void captured.push(call),
        });
        const key = `sk-${'x'.repeat(30)}`;
        records?.complete({
            id: 'patterns',
            name: 'read',
            input: { [key]: { file: 'config.txt' } },
            output: `file contents\n${'a'.repeat(131030)}\nBearer ${key}\n${'z'.repeat(140000)}`,
            failed: false,
        });
        await Promise.resolve();
        expect(JSON.stringify(captured)).not.toContain(key);
        expect(JSON.stringify(captured)).not.toContain('sk-');
        expect(captured[0]?.input).toContain('[REDACTED]');
        expect(captured[0]?.output_original_bytes).toBeGreaterThan(262144);
    });

    test('records exact limits and original lengths even when redaction shrinks text', async () => {
        const captured: RunnerToolRecord[] = [];
        const secret = 'a'.repeat(270000);
        const records = ToolRecords.create(
            {
                recordTool: (call) => void captured.push(call),
            },
            [secret]
        );
        records?.complete({
            id: 'limit',
            name: 'mcp',
            input: 'x'.repeat(262144),
            output: secret,
            failed: false,
        });
        await Promise.resolve();
        expect(captured[0]?.input_original_bytes).toBeUndefined();
        expect(captured[0]?.input?.length).toBe(262144);
        expect(captured[0]?.output_original_bytes).toBe(270000);
        expect(captured[0]?.finished_at).toBeUndefined();
        expect(captured[0]?.exit_code).toBeUndefined();
    });

    test('discards cancelled calls and does not retain their input for later completions', async () => {
        const captured: RunnerToolRecord[] = [];
        const records = ToolRecords.create({
            recordTool: (call) => void captured.push(call),
        });
        records?.start('cancelled', { command: 'sleep 60' });
        records?.clear();
        records?.complete({
            id: 'cancelled',
            name: 'bash',
            output: 'Interrupted',
            failed: true,
        });
        await Promise.resolve();
        expect(captured).toEqual([]);
        records?.start('next', { path: 'example.txt' });
        records?.complete({
            id: 'next',
            name: 'read',
            output: 'file contents',
            failed: false,
        });
        await Promise.resolve();
        expect(captured[0]?.input).toBe('{"path":"example.txt"}');
    });
});
