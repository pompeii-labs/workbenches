import { expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from 'citty';
import { AuthSignIn } from '../../src/auth/signin.js';
import { authSignInCommand } from '../../src/commands/authsignin.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { LocalRuntimeProvider, RuntimeRegistry } from '../../src/runtimes/index.js';
import { NodeHost } from '../../src/workbench/host.js';

for (const runtime of ['e2b', 'daytona']) {
    test(`signin refuses ${runtime} before resolving the Workbench or runner`, async () => {
        await expect(
            runCommand(authSignInCommand, {
                rawArgs: [
                    'unknown-runner',
                    '--runtime',
                    runtime,
                    '--workbench',
                    'never-resolve',
                ],
            })
        ).rejects.toThrow(
            'Native sign-in in a sandbox is a workbenches.dev feature. Use a key: wb auth key <provider>.'
        );
    });
}

test('signin validates runtime, runner, and the Docker image source', async () => {
    await expect(
        runCommand(authSignInCommand, { rawArgs: ['opencode', '--runtime', 'unknown'] })
    ).rejects.toThrow('Sign-in runtime must be local or docker');
    await expect(
        runCommand(authSignInCommand, { rawArgs: ['unknown-runner'] })
    ).rejects.toThrow('Unsupported runner');
    await expect(runCommand(authSignInCommand, { rawArgs: ['pi'] })).rejects.toThrow(
        'pi'
    );
});

test('ahead-of-time sign-in drives the same piped process on the local runtime', async () => {
    let loggedIn = false;
    let submitted = 0;
    const commands: string[][] = [];
    const runtime = new LocalRuntimeProvider({
        host: new NodeHost(),
        findExecutable: (name) => `/fixture/${name}`,
        spawn: (command, options) => {
            commands.push(command);
            if (command.includes('login')) {
                expect(command).toEqual(['claude', 'auth', 'login', '--claudeai']);
                expect(options.stdin).toBe('pipe');
                const exit = Promise.withResolvers<number>();
                return {
                    exited: exit.promise,
                    stdout: new Blob(['https://auth.example/signin\n']).stream(),
                    stderr: new Blob([]).stream(),
                    stdin: {
                        write: () => {
                            submitted++;
                            loggedIn = true;
                            exit.resolve(0);
                        },
                    },
                };
            }
            return {
                exited: Promise.resolve(0),
                stdout: new Blob([
                    command.includes('--version')
                        ? '2.1.318'
                        : JSON.stringify({
                              loggedIn,
                              authMethod: 'claude.ai',
                              subscriptionType: 'pro',
                          }),
                ]).stream(),
                stderr: new Blob([]).stream(),
            };
        },
    });
    await new AuthSignIn(RunnerRegistry.standard(), new RuntimeRegistry([runtime])).run(
        {
            runner: 'claude-code',
            runtime: 'local',
            directory: process.cwd(),
            environment: {},
            home: await mkdtemp(join(tmpdir(), 'workbench-signin-home-')),
            drive: async (signIn) => {
                expect(signIn.needsCode).toBeTrue();
                signIn.submit('MUST_NOT_RENDER_CODE');
            },
        }
    );
    expect(submitted).toBe(1);
    expect(
        commands.some((command) => command.some((part) => part.includes('auth status')))
    ).toBeTrue();
});
