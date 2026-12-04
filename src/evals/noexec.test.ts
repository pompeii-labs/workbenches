import { afterEach, expect, test } from 'bun:test';
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunnerRegistry } from '../runners/registry.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import { LocalRuntimeProvider } from '../runtimes/local.js';
import { StagedRuntimeFiles } from '../runtimes/staging/files.js';
import type { RunnerInvocation } from '../types.js';
import { NodeHost } from '../workbench/host.js';
import { Workbench } from '../workbench/workbench.js';
import { EvalCheck } from './check.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
    );
});

/** Models an executable workspace mount and a noexec temporary home. */
class NoexecCheckRuntime {
    readonly workspaceDirectory = '/workspace';
    readonly environment = { HOME: '/tmp/workbench-home', PATH: '/usr/bin:/bin' };
    refused = 0;

    constructor(
        private readonly runtime: PreparedRuntime,
        private readonly workspace: string
    ) {}

    async stageFiles(directory: string) {
        if (!this.runtime.stageFiles) throw new Error('Missing file staging');
        const staged = await this.runtime.stageFiles(directory);
        return new StagedRuntimeFiles(
            staged.directory.replace(this.workspace, '/workspace'),
            {
                releaseFiles: () => staged.cleanup(),
            }
        );
    }

    launch(invocation: RunnerInvocation) {
        if (
            invocation.command.some((argument) =>
                /(?:^|[\s"'=(])\/tmp\/|\$(?:HOME|\{HOME\})/.test(argument)
            )
        ) {
            this.refused++;
            return {
                exited: Promise.resolve(0),
                stdout: new Blob(['126\nabsent\n']).stream(),
            };
        }
        return this.runtime.launch({
            ...invocation,
            command: invocation.command.map((argument) =>
                argument.replaceAll('/workspace', this.workspace)
            ),
            cwd: this.workspace,
        });
    }

    cancel(child: ReturnType<PreparedRuntime['launch']>) {
        this.runtime.cancel(child);
    }
}

test('checks and relative dependency tools execute in place when tmp and HOME are noexec', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-eval-noexec-'));
    roots.push(root);
    const workspace = join(root, 'workspace');
    await mkdir(join(workspace, '.git'), { recursive: true });
    await mkdir(join(workspace, 'node_modules/.bin'), { recursive: true });
    await mkdir(join(workspace, 'node_modules/tool'));
    await writeFile(
        join(workspace, 'node_modules/tool/bin.sh'),
        '#!/bin/sh\nprintf ran > tool-ran.txt\n',
        { mode: 0o755 }
    );
    await symlink('../tool/bin.sh', join(workspace, 'node_modules/.bin/tool'));
    const support = join(root, 'support');
    await mkdir(support);
    await writeFile(join(support, 'expected.txt'), 'ran');
    const check = join(root, 'check');
    await writeFile(
        check,
        '#!/bin/sh\nset -eu\ncase "$WORKBENCH_EVAL_RESULT" in "$PWD"/.git/*) ;; *) exit 1 ;; esac\n./node_modules/.bin/tool\ntest "$(cat tool-ran.txt)" = "$(cat "$(dirname "$0")/check-files/expected.txt")"\nprintf \'{"verdicts":[{"id":"tool","score":1}]}\' > "$WORKBENCH_EVAL_RESULT"\n',
        { mode: 0o755 }
    );
    const runners = RunnerRegistry.standard();
    const workbench = await Workbench.load(
        resolve('test/fixtures/evals/.workbenches/example'),
        runners
    );
    const local = await new LocalRuntimeProvider({
        host: new NodeHost(),
        findExecutable: () => '/usr/bin/true',
    }).prepare({
        workbench,
        workspaceDirectory: workspace,
        environment: { HOME: '/tmp/workbench-home', PATH: '/usr/bin:/bin' },
        assets: [],
        runner: runners.resolve(workbench.manifest.runner).runtimeContract(),
    });
    await local.preflight();
    try {
        const runtime = new NoexecCheckRuntime(local, workspace);
        runtime.launch({ command: ['/tmp/check'], cwd: '/workspace', env: {} });
        runtime.launch({
            command: ['sh', '-c', '$HOME/check'],
            cwd: '/workspace',
            env: {},
        });
        expect(runtime.refused).toBe(2);
        const grade = await new EvalCheck(runtime).run({
            name: 'workspace-tool',
            split: 'train',
            directory: root,
            prompt: 'Run the tool',
            check,
            checkFiles: [support],
            timeoutMinutes: 1,
        });
        expect(grade.passed).toBe(true);
        expect(grade.verdicts[0]?.id).toBe('tool');
        expect(runtime.refused).toBe(2);
        expect(await readFile(join(workspace, 'tool-ran.txt'), 'utf8')).toBe('ran');
        expect(await readdir(join(workspace, '.git'))).toEqual([]);
    } finally {
        await local.cleanup();
    }
});
