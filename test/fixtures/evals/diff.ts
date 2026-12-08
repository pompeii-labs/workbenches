import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { EvalDiff } from '../../../src/evals/core/diff.js';
import { EvalWorkspace } from '../../../src/evals/workspace.js';
import { RunnerRegistry } from '../../../src/runners/registry.js';
import type { PreparedRuntime } from '../../../src/runtimes/contracts.js';
import { LocalRuntimeProvider } from '../../../src/runtimes/local.js';
import { NodeHost } from '../../../src/workbench/host.js';
import { Workbench } from '../../../src/workbench/workbench.js';

const packageDirectory = process.argv[2];
if (!packageDirectory) throw new Error('Fixture requires a package');
const fixture = await mkdtemp(join(tmpdir(), 'workbench-eval-baseline-test-'));
const workspace = new EvalWorkspace();
let runtime: PreparedRuntime | undefined;
try {
    await writeFile(join(fixture, 'old.txt'), 'original\n');
    await writeFile(join(fixture, '.gitignore'), 'ignored.txt\n');
    await writeFile(join(fixture, 'ignored.txt'), 'before\n');
    const directory = await workspace.create(fixture);
    const identity = await promisify(execFile)('git', [
        '--git-dir',
        workspace.baselineDirectory,
        'log',
        '-1',
        '--format=%an <%ae>%n%cn <%ce>',
    ]);
    if (
        identity.stdout.trim() !==
        'Workbench <eval@workbench.invalid>\nWorkbench <eval@workbench.invalid>'
    )
        throw new Error('Baseline used a person identity');
    await rm(join(directory, 'old.txt'));
    await writeFile(join(directory, 'new.txt'), 'new content\n');
    await writeFile(join(directory, 'ignored.txt'), 'after\n');
    await rm(join(directory, '.git'), { recursive: true, force: true });
    const runners = RunnerRegistry.standard();
    const workbench = await Workbench.load(packageDirectory, runners);
    runtime = await new LocalRuntimeProvider({
        host: new NodeHost(),
        findExecutable: () => '/usr/bin/true',
    }).prepare({
        workbench,
        workspaceDirectory: directory,
        environment: { PATH: '/usr/bin:/bin' },
        assets: [
            { path: directory, access: 'read-write' },
            { path: workspace.baselineDirectory, access: 'read-only' },
        ],
        runner: runners.resolve(workbench.manifest.runner).runtimeContract(),
    });
    await runtime.preflight();
    const diff = await new EvalDiff(runtime).against(
        workspace.baseline,
        workspace.baselineDirectory
    );
    if (
        !diff.includes('-original') ||
        !diff.includes('+new content') ||
        !diff.includes('-before') ||
        !diff.includes('+after')
    )
        throw new Error('Diff lost starting, removed, new, or ignored files');
    console.log(
        JSON.stringify({
            immutable_baseline: true,
            engine_identity: true,
            deleted_file: true,
            added_file: true,
            ignored_file: true,
        })
    );
} finally {
    const cleanup = await Promise.allSettled([
        runtime?.cleanup(),
        workspace.cleanup(),
        rm(fixture, { recursive: true, force: true }),
    ]);
    if (cleanup.some((result) => result.status === 'rejected')) process.exitCode = 1;
}
