import { expect, test } from 'bun:test';
import { homedir } from 'node:os';

import { EvalV2Redaction } from '../../../src/evals/v2/redaction.js';

const redaction = new EvalV2Redaction(
    '/srv/example/.workbench',
    [
        {
            NODE_ENV: 'production',
            EXAMPLE_API_KEY: 'placeholder-key-value',
            EXAMPLE_SETTING: 'declared-value',
            EXAMPLE_DATABASE: 'postgres://person:placeholder@db.example/app',
        },
    ],
    new Set(['EXAMPLE_SETTING'])
);

test('credentials, declared values and logins in addresses are hidden', () => {
    expect(
        redaction.text(
            'placeholder-key-value declared-value postgres://person:placeholder@db.example/app'
        )
    ).toBe('[redacted] [redacted] [redacted]');
});

test('ordinary settings and app routes stay readable', () => {
    const reason = 'The production build opens /home/issues at http://localhost:3000';
    expect(redaction.text(reason)).toBe(reason);
});

test('host folders are hidden', () => {
    expect(
        redaction.text(`${homedir()}/project/a.ts and /srv/example/.workbench/evals`)
    ).toBe('[local path] and [local path]');
});
