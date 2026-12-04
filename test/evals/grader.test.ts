import { expect, test } from 'bun:test';
import {
    type EvalCase,
    type EvalFiles,
    EvalGrader,
    WorkbenchError,
} from '@pompeii-labs/workbench/evals';

const files: EvalFiles = {
    stat: async () => ({ kind: 'file', mode: 0o755 }),
    list: async () => [],
    read: async () => new TextEncoder().encode('#!/bin/sh\nexit 0\n'),
};
const entry: EvalCase = {
    name: 'example',
    split: 'train',
    directory: 'example',
    prompt: 'Task',
    check: 'check',
    timeoutMinutes: 1,
};

for (const [stdout, body, code] of [
    ['0\npresent\n', '', 'EVAL_GRADE_INVALID'],
    ['1\npresent\n', '{"verdicts":[{"id":"check","score":1}]}', 'EVAL_CHECK_FAILED'],
    ['invalid', '', 'EVAL_CHECK_INFRA'],
] as const) {
    test(`classifies ${code} and releases the in-memory bundle`, async () => {
        let released = false;
        await expect(
            new EvalGrader(files, {
                workspaceDirectory: '/workspace',
                stage: async () => ({
                    directory: '/bundle',
                    release: async () => {
                        released = true;
                    },
                }),
                run: async () => ({ code: 0, stdout }),
                read: async () => new TextEncoder().encode(body),
            }).grade(entry)
        ).rejects.toMatchObject({ code });
        expect(released).toBe(true);
    });
}

test('keeps the original grading failure when releasing the bundle also fails', async () => {
    await expect(
        new EvalGrader(files, {
            workspaceDirectory: '/workspace',
            stage: async () => ({
                directory: '/bundle',
                release: async () => {
                    throw new Error('release failed');
                },
            }),
            run: async () => {
                throw new WorkbenchError('EVAL_CHECK_INFRA', 'Check timed out');
            },
            read: async () => undefined,
        }).grade(entry)
    ).rejects.toMatchObject({ message: 'EVAL_CHECK_INFRA: Check timed out' });
});
