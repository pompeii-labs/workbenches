import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from './cli.fixture.js';

test('rubric judge events never enter the trial transcript', async () => {
    const value = await CliFixture.create();
    const result = await value.run([
        'eval',
        'example',
        '--case',
        'write-summary',
        '--trials',
        '1',
        '--no-compare',
        '--yes',
        '--json',
    ]);
    expect(result.code, result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({
        trials: [
            {
                passed: true,
                judge_cost: 0.01,
                transcript: 'transcripts/write-summary/workbench-1.txt',
            },
        ],
    });
    if (
        typeof document !== 'object' ||
        document === null ||
        !('id' in document) ||
        typeof document.id !== 'string'
    )
        throw new Error('Missing eval id');
    const text = await readFile(
        join(
            value.home,
            'evals',
            document.id,
            'transcripts/write-summary/workbench-1.txt'
        ),
        'utf8'
    );
    expect(text).toContain('Created the greeting.');
    expect(text).not.toContain('Clear explanation');
    expect(text).not.toContain('verdicts');
});

test('infrastructure attempts keep separate transcripts including recovery turns and session close events', async () => {
    const value = await CliFixture.create();
    const result = await value.run(
        [
            'eval',
            'example',
            '--case',
            'add-greeting',
            '--trials',
            '1',
            '--no-compare',
            '--yes',
            '--json',
        ],
        'test/fixtures/evals/transcript.ts'
    );
    expect(result.code, result.stderr).toBe(0);
    const document: unknown = JSON.parse(result.stdout);
    expect(document).toMatchObject({
        trials: [
            { passed: null, transcript: 'transcripts/add-greeting/workbench-1.txt' },
            {
                passed: true,
                transcript: 'transcripts/add-greeting/workbench-1-retry-1.txt',
            },
        ],
    });
    if (
        typeof document !== 'object' ||
        document === null ||
        !('id' in document) ||
        typeof document.id !== 'string'
    )
        throw new Error('Missing eval id');
    const root = join(value.home, 'evals', document.id, 'transcripts/add-greeting');
    expect(await readFile(join(root, 'workbench-1.txt'), 'utf8')).toContain(
        'Fixture connection interrupted'
    );
    const text = await readFile(join(root, 'workbench-1-retry-1.txt'), 'utf8');
    for (const part of [
        'Starting the greeting.',
        '→ Write · greeting.txt',
        '✓ Write · greeting.txt',
        '~ created greeting.txt',
        'Created the greeting after recovery.',
        'Fixture session closed',
    ])
        expect(text).toContain(part);
    console.log(`Recovery transcript excerpt:\n${text}`);
});

test('passing and failing trials save rendered transcripts and failures print the relative path', async () => {
    const value = await CliFixture.create();
    const args = [
        'eval',
        'example',
        '--case',
        'add-greeting',
        '--trials',
        '1',
        '--yes',
    ];
    for (const passes of [true, false]) {
        if (!passes)
            await writeFile(
                join(value.packageDirectory, 'evals/train/add-greeting/check'),
                '#!/bin/sh\nexit 1\n'
            );
        const result = await value.run(args);
        expect(result.code, result.stderr).toBe(0);
        const id = /eval_[a-f0-9-]+/.exec(result.stdout)?.[0];
        if (!id) throw new Error('Missing eval id');
        const root = join(value.home, 'evals', id);
        const document: unknown = JSON.parse(
            await readFile(join(root, 'result.json'), 'utf8')
        );
        expect(document).toMatchObject({
            trials: [
                {
                    arm: 'plain',
                    passed: passes,
                    transcript:
                        'transcripts/add-greeting/plain-openai__gpt-5.6-terra-1.txt',
                },
                {
                    arm: 'workbench',
                    passed: passes,
                    transcript: 'transcripts/add-greeting/workbench-1.txt',
                },
            ],
        });
        const path = 'transcripts/add-greeting/workbench-1.txt';
        const text = await readFile(join(root, path), 'utf8');
        expect(text).toContain('Created the greeting.');
        expect(text).not.toContain('\u001b[');
        expect(text).not.toContain('fixture-placeholder-not-a-key');
        if (!passes) {
            expect(result.stdout).toContain('Failures');
            expect(result.stdout).toContain(path);
            console.log(`Transcript excerpt:\n${text}`);
        }
    }
});
