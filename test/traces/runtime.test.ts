import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeTrace } from '@pompeii-labs/workbench/runners/claude-code/trace';
import { OpenCodeTrace } from '@pompeii-labs/workbench/runners/opencode/trace';
import { PiTrace } from '@pompeii-labs/workbench/runners/pi/trace';
import { RunnerRegistry } from '../../src/runners/registry.js';
import type { RunnerInvocation } from '../../src/types.js';

const directories: string[] = [];
afterEach(async () => {
    await Promise.all(
        directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

class CommandRuntime {
    async execute(invocation: RunnerInvocation) {
        const child = Bun.spawn(invocation.command, {
            cwd: invocation.cwd,
            env: invocation.env,
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
        ]);
        return { code, stdout, stderr };
    }
}

test('each registered adapter exposes collection and fails clearly without native state', async () => {
    for (const runner of ['opencode', 'claude-code', 'pi']) {
        const adapter = RunnerRegistry.standard().session(runner).trace;
        expect(adapter).toBeDefined();
        if (!adapter) throw new Error('Trace adapter is missing');
        await expect(
            adapter.collect(
                {
                    execute: async () => ({
                        code: 1,
                        stdout: '',
                        stderr: 'private native diagnostic',
                    }),
                },
                {
                    sessionId: 'session_test',
                    directory: '/native',
                    invocation: { command: [], cwd: '/workspace', env: {} },
                    secrets: [],
                }
            )
        ).rejects.toThrow(`${runner} native session record is unavailable`);
    }
});

test('JSONL readers select the native session within its runtime directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-traces-'));
    directories.push(directory);
    const projects = join(directory, 'projects', 'workspace');
    await mkdir(projects, { recursive: true });
    const pi = await Bun.file(`${import.meta.dir}/../fixtures/traces/pi.jsonl`).text();
    const claude = await Bun.file(
        `${import.meta.dir}/../fixtures/traces/claude.jsonl`
    ).text();
    await writeFile(join(directory, 'record_session_test.jsonl'), pi);
    await writeFile(join(projects, 'session_test.jsonl'), claude);
    const request = {
        sessionId: 'session_test',
        directory,
        invocation: { command: [], cwd: directory, env: { PATH: '/usr/bin:/bin' } },
        secrets: [],
    };
    const runtime = new CommandRuntime();
    expect((await new PiTrace().collect(runtime, request)).trace.runner).toBe('pi');
    expect((await new ClaudeCodeTrace().collect(runtime, request)).trace.runner).toBe(
        'claude-code'
    );
    await writeFile(join(directory, 'duplicate_session_test.jsonl'), pi);
    await expect(new PiTrace().collect(runtime, request)).rejects.toThrow(
        'unavailable'
    );
    await rm(join(projects, 'session_test.jsonl'));
    await symlink(
        join(directory, 'record_session_test.jsonl'),
        join(projects, 'session_test.jsonl')
    );
    await expect(new ClaudeCodeTrace().collect(runtime, request)).rejects.toThrow(
        'unavailable'
    );
});

test('OpenCode exports with the native invocation environment on either CLI version', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-traces-'));
    directories.push(directory);
    const fixture = await Bun.file(
        `${import.meta.dir}/../fixtures/traces/opencode.json`
    ).text();
    const binary = join(directory, 'opencode');
    for (const version of ['2.5.0', '1.17.11']) {
        await writeFile(
            binary,
            [
                '#!/bin/sh',
                'set -eu',
                `if [ "$1" = "--version" ]; then echo "${version}"; exit; fi`,
                'test "$OPENCODE_DB" = "/native/session.db"',
                version.startsWith('2.') ? 'test "$1" = session; shift' : '',
                'test "$1" = export && test "$2" = session_test',
                `cat <<'NATIVE_RECORD'\n${fixture}NATIVE_RECORD`,
            ].join('\n'),
            { mode: 0o700 }
        );
        const result = await new OpenCodeTrace().collect(new CommandRuntime(), {
            sessionId: 'session_test',
            directory,
            invocation: {
                command: [],
                cwd: directory,
                env: {
                    PATH: `${directory}:/usr/bin:/bin`,
                    OPENCODE_DB: '/native/session.db',
                },
            },
            secrets: [],
        });
        expect(result.native.bytes).toEqual(new TextEncoder().encode(fixture));
    }
});
