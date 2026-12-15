import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DiskEvalFiles } from '../../src/evals/files.js';
import { EvalV2Archive } from '../../src/evals/v2/archive.js';
import { EvalV2Grading } from '../../src/evals/v2/grading.js';
import { WorkerPartFiles } from '../../src/workers/partfiles.js';
import { PartFixture } from './partfixture.js';

for (const kind of ['agent', 'judge'] as const) {
    for (const ending of ['completed', 'timeout', 'failed', 'cancelled'] as const) {
        test(`${kind} metadata records the ${ending} session ending`, async () => {
            const f = await PartFixture.create();
            const host = await f.executor();
            const controller = new AbortController();
            try {
                f.action = async (_runtime, runner) => {
                    await runner.emit({
                        type: 'output.text',
                        data: { text: 'Finished work' },
                    });
                    if (ending === 'failed') throw new Error('Native failure');
                    if (ending === 'cancelled') controller.abort();
                    if (ending === 'timeout' || ending === 'cancelled')
                        await new Promise(() => {});
                };
                const part =
                    kind === 'agent'
                        ? { kind, start: { kind: 'empty' as const } }
                        : {
                              kind,
                              start: { kind: 'empty' as const },
                              work: await f.archive({}),
                              hidden: await f.hidden(),
                          };
                const result = await host.execution.run(
                    part,
                    'Work',
                    ending === 'timeout' ? 0.005 : 1,
                    controller.signal
                );
                expect(result).toMatchObject({ ended: ending });
                expect(
                    JSON.parse(await readFile(join(host.output, 'part.json'), 'utf8'))
                ).toMatchObject({ ended: ending });
                if (kind === 'agent')
                    expect(await stat(join(host.output, 'work.tar.gz'))).toBeTruthy();
            } finally {
                await host.cleanup();
                await f.clean();
            }
        });
    }
}

test('part metadata has no ending when no native session started', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    try {
        const result = await host.execution.run(
            {
                kind: 'agent',
                start: { kind: 'archive', url: `${f.server.url}/missing` },
            },
            'Work',
            1
        );
        expect(result).toMatchObject({ ended: null });
    } finally {
        await host.cleanup();
        await f.clean();
    }
});

test('agent deadline starts at the prompt rather than runtime or session startup', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    try {
        f.openingMs = 200;
        f.action = async (_runtime, runner) => {
            await runner.emit({ type: 'output.text', data: { text: 'Finished' } });
        };
        const result = await host.execution.run(
            { kind: 'agent', start: { kind: 'empty' } },
            'Work',
            0.002
        );
        expect(result.broken).toBeNull();
        expect(result.agent_ms).toBeLessThan(120);
    } finally {
        await host.cleanup();
        await f.clean();
    }
});

test('agent uses only starting files, refuses input and returns the portable work and full redacted records', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    try {
        const start = await f.archive({ 'start.txt': 'starting' });
        f.action = async (runtime, runner, prompt) => {
            expect(prompt).toBe('Make a change');
            expect((await readdir(runtime.workspaceDirectory)).sort()).toEqual([
                '.git',
                'start.txt',
            ]);
            const identity = await runtime.execute({
                command: ['git', 'log', '-1', '--format=%an|%ae|%cn|%ce|%s'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(identity.stdout.trim()).toBe(
                'Workbench|workbench@workbench.invalid|Workbench|workbench@workbench.invalid|Starting workspace'
            );
            expect(
                await runner.requestPermission({
                    action: 'write',
                    resources: [],
                    id: 'permission',
                    message: 'Write',
                    allowAlways: false,
                })
            ).toBe('reject');
            expect(
                await runner.requestQuestion?.({ id: 'question', questions: [] })
            ).toEqual({ outcome: 'rejected' });
            await writeFile(join(runtime.workspaceDirectory, 'start.txt'), 'finished');
            await mkdir(join(runtime.workspaceDirectory, 'node_modules'));
            await writeFile(
                join(runtime.workspaceDirectory, 'node_modules/dependency'),
                'installed'
            );
            await writeFile(
                join(runtime.environment.WORKBENCH_OUTPUT_DIR ?? '', 'answer.txt'),
                'returned'
            );
            await runner.emit({ type: 'tool.started', data: { tool: 'write' } });
            runner.recordTool?.({
                id: 'call',
                name: 'write',
                input: 'fixture-placeholder-not-a-key',
                output: 'full tool output',
                failed: false,
            });
            await runner.emit({ type: 'output.text', data: { text: 'Finished' } });
        };
        const result = await host.execution.run(
            { kind: 'agent', start: { kind: 'archive', url: start } },
            'Make a change',
            1
        );
        expect(result).toMatchObject({
            did_work: true,
            broken: null,
            refused_permissions: ['write'],
        });
        expect(result.runner_version).toBeTruthy();
        expect(f.downloads).toHaveLength(1);
        expect(await f.outputNames(host.output)).toEqual([
            'part.json',
            'records.ndjson',
            'work.tar.gz',
        ]);
        const records = await readFile(join(host.output, 'records.ndjson'), 'utf8');
        expect(records).toContain('full tool output');
        expect(records).not.toContain('fixture-placeholder-not-a-key');
        const restored = join(f.cli.root, 'restored');
        await new EvalV2Archive(f.cli.root).unpack(
            join(host.output, 'work.tar.gz'),
            restored
        );
        expect(await readFile(join(restored, 'workspace/start.txt'), 'utf8')).toBe(
            'finished'
        );
        // The checks run in another session, from this copy.
        expect(
            await readFile(join(restored, 'workspace/node_modules/dependency'), 'utf8')
        ).toBe('installed');
        expect(await readFile(join(restored, 'output/answer.txt'), 'utf8')).toBe(
            'returned'
        );
        expect(f.sessions).toBe(1);
        expect(f.closes).toBe(1);
    } finally {
        await host.cleanup();
        await f.clean();
    }
});

for (const [name, run, id] of [
    ['yes', 'exit 0', 'answer'],
    ['no', 'echo no; exit 1', 'answer'],
    ['missing', 'exit 127', 'answer'],
    ['timeout', 'sleep 10', 'answer'],
    ['bad-result', 'echo invalid > "$RESULT"', undefined],
] as const) {
    test(`scripts match direct grading for ${name}`, async () => {
        const f = await PartFixture.create();
        const host = await f.executor();
        try {
            const work = await f.archive({ 'source.txt': 'finished' });
            const hidden = await f.hidden();
            const minutes = 0.002;
            const checks = [{ run, optional: false, ...(id ? { id } : {}) }];
            const result = await host.execution.run(
                { kind: 'scripts', work, hidden, checks },
                'Check work',
                minutes
            );
            expect(result.broken).toBeNull();
            expect(result).toMatchObject({ ended: null });
            const actual: unknown = JSON.parse(
                await readFile(join(host.output, 'scripts.json'), 'utf8')
            );
            const local = join(f.cli.root, 'local');
            await mkdir(local);
            await writeFile(join(local, 'source.txt'), 'finished');
            const entry = {
                name: 'example',
                directory: local,
                prompt: 'Check work',
                timeoutMinutes: minutes,
                checks,
            };
            const expected = await new EvalV2Grading(
                host.workbench,
                new DiskEvalFiles(),
                '',
                f.dependencies()
            ).grade(entry, entry, local);
            expect(actual).toEqual(expected);
            expect(f.sessions).toBe(0);
            expect(f.downloads).toHaveLength(2);
            expect(await f.outputNames(host.output)).toEqual([
                'part.json',
                'scripts.json',
            ]);
        } finally {
            await host.cleanup();
            await f.clean();
        }
    });
}

for (const [name, patch, passed, broken] of [
    ['starting files alone', undefined, false, null],
    [
        'the answer applied',
        '--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-starting\n+solved\n',
        true,
        null,
    ],
    [
        'an answer that does not fit',
        '--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n-other\n+solved\n',
        null,
        'The answer does not apply to the starting files: error:',
    ],
] as const) {
    test(`scripts grade a case's own files with ${name}`, async () => {
        const f = await PartFixture.create();
        const host = await f.executor();
        try {
            const start = await f.archive({ 'source.txt': 'starting\n' });
            const hidden = await f.hidden();
            const run = `test ! -e .git && test ! -e answer.patch && test -f "$CASE/check.txt" && test "$(cat source.txt)" = solved`;
            const result = await host.execution.run(
                {
                    kind: 'scripts',
                    start: { kind: 'archive', url: start },
                    ...(patch
                        ? { patch: await f.archive({ 'answer.patch': patch }) }
                        : {}),
                    hidden,
                    checks: [{ run, id: 'solved' }],
                },
                'Check',
                1
            );
            if (broken) {
                expect(result.broken).toStartWith(broken);
                expect(await f.outputNames(host.output)).toEqual(['part.json']);
                return;
            }
            expect(result.broken).toBeNull();
            expect(
                JSON.parse(await readFile(join(host.output, 'scripts.json'), 'utf8'))
            ).toMatchObject({ passed, problems: [] });
            expect(f.sessions).toBe(0);
        } finally {
            await host.cleanup();
            await f.clean();
        }
    });
}

test('scripts use isolated hidden, home and temporary folders without mutating finished work', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    try {
        const work = await f.archive({ 'source.txt': 'finished' });
        const hidden = await f.hidden();
        const run = `
test "$(cat "$CASE/check.txt")" = "case support" &&
test "$(cat "$SHARED/check.txt")" = "shared support" &&
test "$(cat "$REPLY")" = "finished reply" &&
test "$(cat "$OUTPUT/file.txt")" = "returned" &&
test -d "$HOME" && test -d "$TMPDIR" &&
test -z "\${RESULT+x}" &&
test "$(cat source.txt)" = "finished" &&
printf changed > source.txt`;
        const result = await host.execution.run(
            { kind: 'scripts', work, hidden, checks: [{ run, id: 'isolated' }] },
            'Check',
            1
        );
        expect(result.broken).toBeNull();
        const grade: unknown = JSON.parse(
            await readFile(join(host.output, 'scripts.json'), 'utf8')
        );
        expect(grade).toMatchObject({ passed: true, problems: [] });
        for (const request of f.requests)
            expect(
                await stat(request.workspaceDirectory).catch(() => undefined)
            ).toBeUndefined();
        const fresh = await new WorkerPartFiles(f.server.url, host.root).archive(
            work,
            false
        );
        expect(await readFile(join(fresh, 'workspace/source.txt'), 'utf8')).toBe(
            'finished'
        );
    } finally {
        await host.cleanup();
        await f.clean();
    }
});
