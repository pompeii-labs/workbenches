import { expect, test } from 'bun:test';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EvalV2Files } from '../../src/evals/core/v2/files.js';
import { EvalV2Packages } from '../../src/evals/core/v2/packages.js';
import { EvalV2JudgeHost } from '../../src/evals/v2/judge.js';
import { EvalV2Staging } from '../../src/evals/v2/staging.js';
import { EvalV2TreeFiles } from '../../src/evals/v2/treefiles.js';
import { bareRepository } from './fixture.js';
import { PartFixture } from './partfixture.js';

test('a zero-token judge usage event alone does not claim work was done', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    try {
        f.action = async (_runtime, runner) => {
            await runner.emit({
                type: 'usage.updated',
                data: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
            });
        };
        const result = await host.execution.run(
            {
                kind: 'judge',
                start: { kind: 'empty' },
                work: await f.archive({}),
                hidden: await f.hidden(),
            },
            'Judge',
            1
        );
        expect(result).toMatchObject({ did_work: false, broken: null });
    } finally {
        await host.cleanup();
        await f.clean();
    }
});

test('judge diff equals the local judge for changed, deleted, new, ignored and renamed files', async () => {
    const f = await PartFixture.create();
    const host = await f.executor();
    const staging = new EvalV2Staging(f.runners);
    try {
        const starting = {
            '.gitignore': 'ignored.txt\n',
            'changed.txt': 'before\n',
            'deleted.txt': 'deleted\n',
            'old.txt': 'renamed content\n',
        };
        const finished = {
            '.gitignore': 'ignored.txt\n',
            'changed.txt': 'after\n',
            'new.txt': 'new\n',
            'ignored.txt': 'ignored\n',
            'renamed.txt': 'renamed content\n',
        };
        const start = await f.archive(starting);
        const work = await f.archive(finished);
        const hidden = await f.hidden();
        const diffs: string[] = [];
        f.action = async (runtime, runner, prompt) => {
            expect(prompt).toBe('Judge this finished work');
            if (!diffs.length) {
                const { CASE, SHARED, REPLY, OUTPUT } = runtime.environment;
                if (!CASE || !SHARED || !REPLY || !OUTPUT)
                    throw new Error('Missing judge grading locations');
                expect(await readFile(join(CASE, 'check.txt'), 'utf8')).toBe(
                    'case support'
                );
                expect(await readFile(join(SHARED, 'check.txt'), 'utf8')).toBe(
                    'shared support'
                );
                expect(await readFile(REPLY, 'utf8')).toBe('finished reply');
                expect(await readFile(join(OUTPUT, 'file.txt'), 'utf8')).toBe(
                    'returned'
                );
            }
            const diff = await runtime.execute({
                command: ['git', 'diff', '--binary'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(diff.code).toBe(0);
            diffs.push(diff.stdout);
            expect(
                await runner.requestPermission({
                    id: 'write',
                    action: 'write',
                    resources: [],
                    message: 'Write',
                    allowAlways: false,
                })
            ).toBe('reject');
            expect(
                await runner.requestQuestion({ id: 'question', questions: [] })
            ).toEqual({ outcome: 'rejected' });
            await writeFile(
                join(runtime.environment.WORKBENCH_OUTPUT_DIR ?? '', 'evidence.txt'),
                'evidence'
            );
            await runner.emit({ type: 'output.text', data: { text: 'Judged' } });
        };
        const result = await host.execution.run(
            {
                kind: 'judge',
                start: { kind: 'archive', url: start },
                work,
                hidden,
            },
            'Judge this finished work',
            1
        );
        expect(result).toMatchObject({
            broken: null,
            did_work: true,
            refused_permissions: ['write'],
            notes: [],
        });
        expect(result.runner_version).toBeTruthy();
        const seed = await staging.directory();
        const finish = await staging.directory();
        for (const [name, text] of Object.entries(starting))
            await writeFile(join(seed, name), text);
        for (const [name, text] of Object.entries(finished))
            await writeFile(join(finish, name), text);
        const source = await staging.freeze(host.workbench);
        const judge = new EvalV2JudgeHost(
            new EvalV2Packages(source, Bun.YAML.stringify, Bun.YAML.parse).self,
            {
                route: {
                    provider: 'openai',
                    nativeProvider: 'openai',
                    nativeModel: 'gpt-5.6-terra',
                    authenticationMethod: 'api',
                },
            },
            'local',
            f.dependencies(),
            new EvalV2Files(source),
            'evals/shared',
            {
                name: 'example',
                directory: 'evals/cases/example',
                prompt: '',
                checks: [],
                timeoutMinutes: 1,
            },
            await new EvalV2TreeFiles(seed).read(),
            finish,
            join(f.cli.root, 'retained')
        );
        expect(
            (await judge.run({ prompt: 'Judge this finished work', checks: [] }))
                .problem
        ).toBeUndefined();
        expect(diffs).toHaveLength(2);
        expect(diffs[0]).toBe(diffs[1]);
        expect(diffs[0]).toContain('changed.txt');
        expect(diffs[0]).toContain('deleted file');
        expect(diffs[0]).toContain('new file');
        expect(diffs[0]).not.toContain('ignored.txt');
        const evidence = join(host.output, 'evidence');
        const directories = await readdir(evidence);
        expect(directories).toHaveLength(1);
        expect(
            await readFile(join(evidence, directories[0] ?? '', 'evidence.txt'), 'utf8')
        ).toBe('evidence');
        expect(f.downloads).toHaveLength(3);
        expect(await f.outputNames(host.output)).toEqual([
            'evidence',
            'part.json',
            'records.ndjson',
        ]);
    } finally {
        await staging.cleanup();
        await host.cleanup();
        await f.clean();
    }
});

test('repository agent has one clean baseline and no GitHub variables or fetch history', async () => {
    const f = await PartFixture.create();
    const remote = await bareRepository({
        '.gitattributes': 'notes.txt text eol=crlf\n',
    });
    const host = await f.executor(remote.api);
    try {
        f.action = async (runtime, runner) => {
            expect(
                Object.keys(runtime.environment).some(
                    (name) => name.startsWith('GH_') || name.startsWith('GITHUB_')
                )
            ).toBe(false);
            for (const name of ['FETCH_HEAD', 'shallow', 'logs'])
                expect(
                    await stat(join(runtime.workspaceDirectory, '.git', name)).catch(
                        () => undefined
                    )
                ).toBeUndefined();
            const log = await runtime.execute({
                command: ['git', 'rev-list', '--count', 'HEAD'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(log.stdout.trim()).toBe('1');
            const remotes = await runtime.execute({
                command: ['git', 'remote'],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(remotes.stdout).toBe('');
            const config = await readFile(
                join(runtime.workspaceDirectory, '.git/config'),
                'utf8'
            );
            expect(config).not.toContain('placeholder-fetch-credential');
            expect(config).not.toContain(remote.url);
            expect(
                await readFile(join(runtime.workspaceDirectory, 'notes.txt'), 'utf8')
            ).toBe('first\n');
            const fetched = await runtime.execute({
                command: ['git', 'cat-file', '-e', remote.commit],
                cwd: runtime.workspaceDirectory,
                env: runtime.environment,
            });
            expect(fetched.code).not.toBe(0);
            await runner.emit({ type: 'output.text', data: { text: 'Finished' } });
        };
        const result = await host.execution.run(
            {
                kind: 'agent',
                start: {
                    kind: 'repository',
                    url: remote.url,
                    ref: remote.commit,
                    credential: 'placeholder-fetch-credential',
                },
            },
            'Work',
            1
        );
        expect(result.broken).toBeNull();
        expect(f.sessions).toBe(1);
    } finally {
        await host.cleanup();
        await remote.cleanup();
        await f.clean();
    }
});

for (const kind of ['agent', 'judge', 'scripts'] as const) {
    for (const ending of ['cancel', 'timeout'] as const) {
        test(`${kind} ${ending} closes its session or command and releases runtime copies`, async () => {
            const f = await PartFixture.create();
            const host = await f.executor();
            const controller = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                const work = await f.archive({ 'start.txt': 'starting' });
                const hidden = await f.hidden();
                f.action = async (runtime, runner) => {
                    await writeFile(
                        join(runtime.workspaceDirectory, 'finished.txt'),
                        'kept'
                    );
                    await runner.emit({
                        type: 'tool.started',
                        data: { tool: 'write' },
                    });
                    if (ending === 'cancel')
                        timer = setTimeout(() => controller.abort(), 20);
                    await new Promise(() => {});
                };
                const part =
                    kind === 'scripts'
                        ? {
                              kind,
                              work,
                              hidden,
                              checks: [
                                  { run: 'sleep 20', id: 'waits', timeout: 0.002 },
                              ],
                          }
                        : kind === 'judge'
                          ? {
                                kind,
                                work,
                                hidden,
                                start: { kind: 'empty' as const },
                            }
                          : { kind, start: { kind: 'empty' as const } };
                if (kind === 'scripts' && ending === 'cancel')
                    timer = setTimeout(() => controller.abort(), 100);
                const result = await host.execution.run(
                    part,
                    'Wait',
                    ending === 'timeout' ? 0.004 : 1,
                    controller.signal
                );
                if (kind !== 'scripts' || ending === 'cancel')
                    expect(result.broken).toBeTruthy();
                else {
                    const grade: unknown = JSON.parse(
                        await readFile(join(host.output, 'scripts.json'), 'utf8')
                    );
                    expect(grade).toMatchObject({ passed: null });
                }
                if (kind !== 'scripts') {
                    expect(f.cancels).toBe(1);
                    expect(f.closes).toBe(1);
                }
                if (kind === 'agent' && ending === 'timeout')
                    expect(await stat(join(host.output, 'work.tar.gz'))).toBeTruthy();
                for (const request of f.requests)
                    expect(
                        await stat(request.workspaceDirectory).catch(() => undefined)
                    ).toBeUndefined();
            } finally {
                clearTimeout(timer);
                await host.cleanup();
                expect(await stat(host.root).catch(() => undefined)).toBeUndefined();
                await f.clean();
            }
        });
    }
}
