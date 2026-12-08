import { afterEach, expect, test } from 'bun:test';
import {
    cp,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import { LocalRuntimeProvider } from '../runtimes/local.js';
import { StagedRuntimeFiles } from '../runtimes/staging/files.js';
import { NodeHost } from '../workbench/host.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalCheck } from './check.js';
import type { EvalCase } from './core/contracts.js';
import { EvalFormat } from './format.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

test('local checks run in place in a discarded grading workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-check-test-'));
    roots.push(root);
    const packageDirectory = resolve('test/fixtures/evals/.workbenches/example');
    const definition = await new EvalFormat().load(packageDirectory);
    const entry = definition?.cases.find((entry) => entry.name === 'add-greeting');
    if (!entry?.reference) throw new Error('Missing example case');
    const workbench = await Workbench.load(packageDirectory, RunnerRegistry.standard());
    const workspace = join(root, 'workspace');
    await cp(entry.reference, workspace, { recursive: true });
    const runtime = await new LocalRuntimeProvider({
        host: new NodeHost(),
        findExecutable: () => '/usr/bin/true',
    }).prepare({
        workbench,
        workspaceDirectory: workspace,
        environment: { PATH: '/usr/bin:/bin' },
        assets: [],
        runner: RunnerRegistry.standard()
            .resolve(workbench.manifest.runner)
            .runtimeContract(),
    });
    await runtime.preflight();
    try {
        const grade = await new EvalCheck(runtime).run(entry);
        expect(grade.passed).toBe(true);
        await writeFile(join(workspace, 'greeting.txt'), 'Wrong\n');
        expect((await new EvalCheck(runtime).run(entry)).passed).toBe(false);
        const check = join(root, 'check');
        await writeFile(
            check,
            '#!/bin/sh\nprintf changed > greeting.txt\nprintf \'{"verdicts":[{"id":"partial","score":0.5}]}\' > "$WORKBENCH_EVAL_RESULT"\n',
            { mode: 0o700 }
        );
        const custom: EvalCase = { ...entry, check };
        const partial = await new EvalCheck(runtime).run(custom);
        expect(partial.score).toBe(0.5);
        expect(partial.passed).toBe(false);
        expect(await readFile(join(workspace, 'greeting.txt'), 'utf8')).toBe('changed');
        expect(await readFile(join(entry.reference, 'greeting.txt'), 'utf8')).toBe(
            'Hello\n'
        );
        expect((await readdir(workspace)).toSorted()).toEqual([
            '.git',
            'README.md',
            'greeting.txt',
        ]);
        expect(await readdir(join(workspace, '.git'))).toEqual([]);
        await writeFile(
            check,
            '#!/bin/sh\nprintf \'{"verdicts":[{"id":"check","score":1}]}\' > "$WORKBENCH_EVAL_RESULT"\nexit 1\n'
        );
        await expect(new EvalCheck(runtime).run(custom)).rejects.toMatchObject({
            code: 'EVAL_CHECK_FAILED',
        });
        await writeFile(check, '#!/bin/sh\n: > "$WORKBENCH_EVAL_RESULT"\n');
        await expect(new EvalCheck(runtime).run(custom)).rejects.toMatchObject({
            code: 'EVAL_GRADE_INVALID',
        });
    } finally {
        await runtime.cleanup();
    }
});

test('non-local check execution only launches commands in the supplied runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-check-remote-test-'));
    roots.push(root);
    const check = join(root, 'check');
    await mkdir(join(root, 'workspace'));
    await writeFile(
        check,
        `#!/bin/sh\n${'# large hidden check\n'.repeat(10000)}exit 99\n`,
        { mode: 0o700 }
    );
    let launched = 0;
    let staged: string | undefined;
    let released = 0;
    const remote = {
        workspaceDirectory: '/workspace',
        environment: {},
        async stageFiles(directory: string) {
            staged = directory;
            expect((await readFile(join(directory, 'check'))).length).toBeGreaterThan(
                200000
            );
            return new StagedRuntimeFiles('/workspace/.git/workbench-grading-fixture', {
                async releaseFiles() {
                    released++;
                },
            });
        },
        launch(invocation: { command: string[] }) {
            expect(invocation.command.join(' ').length).toBeLessThan(4096);
            expect(invocation.command.join(' ')).not.toContain('base64');
            expect(invocation.command.join(' ')).not.toContain('/tmp/');
            expect(invocation.command.join(' ')).not.toContain('"$root/workspace"');
            launched++;
            return {
                exited: Promise.resolve(0),
                stdout: new Blob(['0\nabsent\n']).stream(),
            };
        },
        cancel() {
            throw new Error('Unexpected cancellation');
        },
    };
    const grade = await new EvalCheck(remote).run({
        name: 'remote-check',
        split: 'train',
        directory: root,
        prompt: 'Task',
        check,
        timeoutMinutes: 1,
    });
    expect(grade.passed).toBe(true);
    expect(launched).toBe(1);
    expect(released).toBe(1);
    if (!staged) throw new Error('Check bundle was not staged');
    expect(await stat(staged).catch(() => undefined)).toBeUndefined();
});

test('check timeout cancels the supplied runtime command and becomes infrastructure failure', async () => {
    const definition = await new EvalFormat().load(
        resolve('test/fixtures/evals/.workbenches/example')
    );
    const entry = definition?.cases[0];
    if (!entry) throw new Error('Missing check fixture');
    const child = {
        exited: new Promise<number>(() => {}),
        stdout: new Blob(['0\nabsent\n']).stream(),
    };
    let cancellations = 0;
    const runtime = {
        workspaceDirectory: '/workspace',
        environment: {},
        async stageFiles() {
            return new StagedRuntimeFiles('/workspace/.git/workbench-grading-fixture', {
                async releaseFiles() {},
            });
        },
        launch: () => child,
        cancel() {
            cancellations++;
        },
    };
    await expect(
        new EvalCheck(runtime).run({ ...entry, timeoutMinutes: 0.0001 })
    ).rejects.toMatchObject({ code: 'EVAL_CHECK_INFRA' });
    expect(cancellations).toBe(1);
});
