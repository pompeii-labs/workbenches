import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildOpenCodeInvocation,
    publicInvocation,
} from '../../src/runners/opencode/invocation.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { LocalRuntimeProvider } from '../../src/runtimes/local.js';
import { NodeHost } from '../../src/workbench/host.js';
import { Workbench } from '../../src/workbench/workbench.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

for (const evalWorkspace of [false, true]) {
    test(`local OpenCode uses real paths for ${evalWorkspace ? 'an eval workspace under a symlinked temp directory' : 'a symlinked workspace'}`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-local-paths-'));
        roots.push(root);
        const target = join(root, 'target');
        const alias = join(root, 'alias');
        await mkdir(target);
        await symlink(target, alias, 'dir');
        let workspace = alias;
        if (evalWorkspace) {
            const child = Bun.spawn(
                [
                    process.execPath,
                    '-e',
                    `import { EvalWorkspace } from ${JSON.stringify(join(import.meta.dir, '../../src/evals/workspace.ts'))}; console.log(await new EvalWorkspace().create());`,
                ],
                {
                    env: { PATH: '/usr/bin:/bin', TMPDIR: alias, HOME: root },
                    stdout: 'pipe',
                    stderr: 'pipe',
                }
            );
            workspace = (await new Response(child.stdout).text()).trim();
            expect(await child.exited).toBe(0);
            expect(workspace.startsWith(`${alias}/`)).toBe(true);
        }
        const packageDirectory = join(target, '.workbenches/core');
        await mkdir(packageDirectory, { recursive: true });
        await writeFile(
            join(packageDirectory, 'workbench.yml'),
            'spec: 0\nname: path-fixture\nversion: 0.1.0\nrunner: opencode\nmodel:\n  id: openai/gpt-5.6-terra\nruntime: local\ninstructions: instructions.md\n'
        );
        await writeFile(join(packageDirectory, 'instructions.md'), 'Follow the task.');
        const outbox = join(alias, 'outbox');
        const named = join(alias, 'named');
        await mkdir(outbox);
        await mkdir(named);
        let launchedCwd: string | undefined;
        const runtime = await new LocalRuntimeProvider({
            host: new NodeHost(),
            findExecutable: () => '/bin/opencode',
            spawn: (_command, options) => {
                launchedCwd = options.cwd;
                return { exited: Promise.resolve(0) };
            },
        }).prepare({
            workbench: await Workbench.load(
                packageDirectory,
                RunnerRegistry.standard()
            ),
            workspaceDirectory: workspace,
            environment: {},
            runner: { executable: 'opencode', standardInput: false },
            assets: [
                { path: workspace, access: 'read-write' },
                { path: named, access: 'read-write', workspace: 'extra' },
            ],
            outcome: { directory: outbox },
        });
        try {
            const canonical = await realpath(workspace);
            const invocation = buildOpenCodeInvocation(
                runtime.workbench,
                'Add util.js',
                runtime.environment,
                undefined,
                runtime.workspaceDirectory
            );
            expect(invocation.cwd).toBe(canonical);
            expect(invocation.env.PWD).toBe(canonical);
            expect(invocation.command).toContain(canonical);
            expect(runtime.workspaces).toEqual([
                { name: 'extra', path: await realpath(named), access: 'read-write' },
            ]);
            expect(runtime.pathFor(join(workspace, 'util.js'))).toBe(
                join(canonical, 'util.js')
            );
            expect(publicInvocation(invocation).opencode_config).toMatchObject({
                permission: {
                    external_directory: { [`${await realpath(outbox)}/*`]: 'allow' },
                },
            });
            await runtime.preflight();
            runtime.launch(invocation);
            expect(launchedCwd).toBe(canonical);
        } finally {
            await runtime.cleanup();
        }
    });
}
