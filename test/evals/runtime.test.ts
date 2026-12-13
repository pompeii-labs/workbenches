import { afterEach, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { EvalCheck } from '../../src/evals/check.js';
import { EvalAssessment } from '../../src/evals/core/assessment.js';
import { EvalDiff } from '../../src/evals/core/diff.js';
import { EvalGrader } from '../../src/evals/core/grader.js';
import { EvalRuntime } from '../../src/evals/core/runtime.js';
import { EvalFormat } from '../../src/evals/format.js';
import { EvalWorkspace } from '../../src/evals/workspace.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { LocalRuntimeProvider } from '../../src/runtimes/local.js';
import { MemoryAssetSource } from '../../src/runtimes/staging/memory/source.js';
import { MemoryTransfer } from '../../src/runtimes/staging/memory/transfer.js';
import { TarArchive } from '../../src/runtimes/staging/tar.js';
import { NodeHost } from '../../src/workbench/host.js';
import { Workbench } from '../../src/workbench/workbench.js';
import {
    cleanTemporaryDirectories,
    daytonaProvider,
    FakeClient,
    rules,
} from '../runtimes/daytona/fixture.js';

afterEach(cleanTemporaryDirectories);

test('assessment over the in-memory adapter matches the local fixture grade and judge diff', async () => {
    const directory = resolve('test/fixtures/evals/.workbenches/example');
    const definition = await new EvalFormat().load(directory);
    const original = definition?.cases.find((entry) => entry.name === 'add-greeting');
    if (!original?.reference) throw new Error('Missing example case');
    const reference = original.reference;
    const entry = {
        ...original,
        rubric: {
            body: 'Reward the requested greeting.',
            criteria: [{ id: 'greeting', weight: 1, description: 'Correct greeting.' }],
        },
    };
    const files = new MemoryAssetSource();
    const copy = async (path: string): Promise<void> => {
        for (const child of await readdir(path, { withFileTypes: true })) {
            const name = join(path, child.name);
            if (child.isDirectory()) {
                files.directory(name);
                await copy(name);
            } else files.file(name, await readFile(name));
        }
    };
    await copy(directory);
    const workspace = new EvalWorkspace();
    const workbench = await Workbench.load(directory, RunnerRegistry.standard());
    const local = await new LocalRuntimeProvider({
        host: new NodeHost(),
        findExecutable: () => '/usr/bin/true',
    }).prepare({
        workbench,
        workspaceDirectory: await workspace.create(entry.fixture, entry.reference),
        environment: { PATH: '/usr/bin:/bin' },
        assets: [],
        runner: RunnerRegistry.standard()
            .resolve(workbench.manifest.runner)
            .runtimeContract(),
    });
    try {
        await local.preflight();
        let localDiff = '';
        const judge = (receive: (diff: string) => void) => ({
            grade: async (input: { diff: string }) => {
                receive(input.diff);
                return {
                    verdicts: [
                        { id: 'greeting', score: 1, weight: 1, required: false },
                    ],
                    cost: 0,
                    inputTokens: 0,
                    outputTokens: 0,
                };
            },
        });
        const diff = await new EvalDiff(local).against(
            workspace.baseline,
            workspace.baselineDirectory
        );
        expect(diff).toContain('+Hello\n');
        const expected = await new EvalAssessment(
            { grade: (check) => new EvalCheck(local).run(check) },
            async () => diff,
            judge((value) => {
                localDiff = value;
            })
        ).grade(entry, true);

        await copy(workspace.baselineDirectory);
        const client = new FakeClient();
        const sandbox = client.sandbox;
        sandbox.commandOutput = '0\nabsent\n';
        sandbox.diffOutput = diff;
        const remote = await daytonaProvider({
            client,
            assets: files,
            transfer: new MemoryTransfer(files, rules),
        }).prepareGrading(
            {
                workbench: {
                    ...workbench,
                    manifest: {
                        ...workbench.manifest,
                        runtimes: {
                            daytona: { class: 'linux', image: 'example/grading:1' },
                        },
                    },
                },
                workspaceDirectory: '/finished',
                environment: {},
                purpose: 'build',
                assets: [],
            },
            {
                baselineDirectory: workspace.baselineDirectory,
                workspace: await Promise.all(
                    (await files.list(reference)).map(async (name) => ({
                        name,
                        type: 'file' as const,
                        mode: 0o644,
                        content: await files.read(`${reference}/${name}`),
                    }))
                ),
            }
        );
        try {
            await remote.preflight();
            const adapter = new EvalRuntime(remote);
            let remoteDiff = '';
            const actual = await new EvalAssessment(
                new EvalGrader(files, adapter),
                () =>
                    new EvalDiff(adapter).against(
                        workspace.baseline,
                        workspace.baselineDirectory
                    ),
                judge((value) => {
                    remoteDiff = value;
                })
            ).grade(entry, true);
            expect(actual).toEqual(expected);
            expect(actual.grade.passed).toBe(true);
            expect(remoteDiff).toBe(localDiff);
            const execution = sandbox.runs.find(({ command }) =>
                command.includes('diff --cached')
            );
            expect(execution?.command).toContain(
                remote.pathFor(workspace.baselineDirectory)
            );
            expect(execution?.command).toContain(workspace.baseline);
            expect(execution?.options.cwd).toBe('/workspace');
            expect(sandbox.started).toHaveLength(1);
            const bundle = [...sandbox.uploads].find(([path]) =>
                path.includes('workbench-eval-bundle')
            );
            expect(
                (await TarArchive.gunzip(bundle?.[1] ?? new Uint8Array()))
                    .entries()
                    .some(({ name }) => name === 'check-files/helpers/assert.sh')
            ).toBe(true);
        } finally {
            await remote.cleanup();
        }
    } finally {
        await local.cleanup();
        await workspace.cleanup();
    }
});
