import { describe, expect, test } from 'bun:test';
import { parseServerMessage } from '../../src/workers/protocol.js';
import { runStart } from './fixture.js';

const url = 'https://api.example.test/files';
const seed = { kind: 'empty' };
const parts = [
    { kind: 'agent', start: seed },
    { kind: 'scripts', work: url, hidden: url, checks: [{ id: 'yes', run: 'true' }] },
    { kind: 'scripts', start: seed, hidden: url, checks: [{ run: 'true' }] },
    { kind: 'scripts', start: seed, patch: url, hidden: url, checks: [] },
    { kind: 'judge', start: seed, work: url, hidden: url },
];
const parse = (evalPart: unknown, workspace: unknown = null) =>
    parseServerMessage(JSON.stringify({ ...runStart(), workspace, eval: evalPart }));

describe('worker eval assignment', () => {
    test('accepts each part and each starting source', () => {
        for (const part of parts) expect(parse(part)).toMatchObject({ eval: part });
        for (const start of [
            { kind: 'archive', url },
            { kind: 'repository', url, ref: 'main', credential: null },
        ])
            expect(parse({ kind: 'agent', start })).toMatchObject({
                eval: { start },
            });
    });

    test('rejects malformed parts before admission or downloads', () => {
        for (const part of [
            null,
            false,
            [],
            '',
            {},
            { kind: 'other' },
            ...parts.map((part) => ({ ...part, extra: true })),
            ...['hidden', 'work', 'checks'].map((key) => ({ ...parts[0], [key]: url })),
            { kind: 'agent', start: { kind: 'empty', url } },
            { kind: 'agent', start: { kind: 'archive' } },
            ...['file:///etc/passwd', 'https://u:p@x.test/a', 'bad'].map((url) => ({
                kind: 'agent',
                start: { kind: 'archive', url },
            })),
            ...[
                null,
                [],
                {},
                { kind: 'repository', url, ref: '-x', credential: null },
                { kind: 'repository', url, ref: 'main', credential: 4 },
            ].map((start) => ({ kind: 'agent', start })),
            { kind: 'scripts', work: url, hidden: url },
            { kind: 'scripts', hidden: url, checks: [] },
            { kind: 'scripts', start: seed, work: url, hidden: url, checks: [] },
            { kind: 'scripts', work: url, patch: url, hidden: url, checks: [] },
            { kind: 'scripts', start: seed, patch: 'bad', hidden: url, checks: [] },
            ...[
                null,
                {},
                [null],
                [{ run: '' }],
                [{ run: 'true', optional: 'yes' }],
                [{ run: 'true', timeout: 0 }],
                [{ run: 'true', id: 2 }],
                [{ run: 'true', judge: 'no' }],
            ].map((checks) => ({ kind: 'scripts', work: url, hidden: url, checks })),
            { kind: 'judge', start: seed, work: url },
            { kind: 'judge', start: seed, work: url, hidden: url, checks: [] },
        ])
            expect(() => parse(part)).toThrow('run.start.eval');
        expect(() => parse(parts[0], { url, repository: 'a/b', ref: 'main' })).toThrow(
            'run.start.eval'
        );
    });
});
