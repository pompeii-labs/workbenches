import { expect, test } from 'bun:test';
import type { NativeSignInRequest } from '../../src/auth/contracts.js';
import { OpenCodeSignIn } from '../../src/runners/opencode/signin.js';
import type { PreparedRuntime } from '../../src/runtimes/contracts.js';
import { FakeOpenCodeServer, fixtureWorkbench } from '../runners/opencode/fixture.js';

function fixture() {
    const fake = new FakeOpenCodeServer();
    const workbench = fixtureWorkbench('/package', '/repo');
    const runtime: PreparedRuntime = {
        name: 'local',
        workbench,
        workspaceDirectory: '/repo',
        environment: {},
        workspaces: [],
        nativeAuthentication: 'persistent',
        pathFor: (path) => path,
        preflight: async () => {
            throw new Error('unused');
        },
        execute: async () => ({ code: 0, stdout: '● OpenAI oauth', stderr: '' }),
        interact: async () => 0,
        launch: () => {
            throw new Error('unused');
        },
        launchSession: () => {
            throw new Error('unused');
        },
        launchService: (build) => {
            const invocation = build({ hostname: '127.0.0.1', port: 0 });
            expect(invocation.command.slice(0, 2)).toEqual(['opencode', 'serve']);
            return fake.launch();
        },
        cancel: (child) => child.kill?.(),
        cleanup: async () => {},
    };
    const request: NativeSignInRequest = {
        runtime,
        nativeProvider: 'openai',
        runner: {
            native: (runtime, command) => ({
                command,
                cwd: runtime.workspaceDirectory,
                env: {},
            }),
        },
    };
    return {
        fake,
        request,
        driver: new OpenCodeSignIn(
            (input, init) => fake.fetch(input, init),
            () => 'test-password'
        ),
    };
}

test('OpenCode sign-in uses its server device flow and confirms the native probe', async () => {
    const f = fixture();
    const signIn = await f.driver.start(f.request);
    expect(signIn.url).toBe('https://auth.example/device');
    expect(signIn.needsCode).toBeFalse();
    expect(signIn.userCode).toBe('TEST-CODE');
    expect(() => signIn.submit('MUST_NOT_RENDER_CODE')).toThrow(
        'does not accept a code'
    );
    await signIn.done;
    expect(f.fake.authenticationRequests).toEqual([
        'methods',
        'authorize:openai:0',
        'callback:openai:0',
    ]);
    expect(f.fake.createdSessions).toBe(0);
    expect(f.fake.kills).toBe(1);
});

test('OpenCode refuses completion when the native probe remains logged out', async () => {
    const f = fixture();
    f.request.runtime.execute = async () => ({ code: 0, stdout: '', stderr: '' });
    const signIn = await f.driver.start(f.request);
    await expect(signIn.done).rejects.toThrow('Sign-in not completed.');
    expect(f.fake.kills).toBe(1);
});

test('cancelling a device authorization settles the flow and closes the server', async () => {
    const f = fixture();
    f.fake.authenticationDelayMs = 150;
    const signIn = await f.driver.start(f.request);
    signIn.cancel();
    await expect(signIn.done).rejects.toThrow('Sign-in not completed.');
    expect(f.fake.kills).toBe(1);
});
