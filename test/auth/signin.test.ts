import { expect, test } from 'bun:test';
import { ClaudeCodeSignIn } from '../../src/auth/claudecode.js';
import type { SpawnedRunner } from '../../src/types.js';

function fixture() {
    const exit = Promise.withResolvers<number>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const writer = output.writable.getWriter();
    const errorOutput = new TransformStream<Uint8Array, Uint8Array>();
    const errorWriter = errorOutput.writable.getWriter();
    const writes: string[] = [];
    let loggedIn = false;
    let cancelled = false;
    const child: SpawnedRunner = {
        exited: exit.promise,
        stdout: output.readable,
        stderr: errorOutput.readable,
        stdin: { write: (value) => writes.push(String(value)) },
    };
    const driver = new ClaudeCodeSignIn({
        launch: () => child,
        probe: async () => loggedIn,
        cancel: () => {
            cancelled = true;
            exit.resolve(143);
        },
    });
    return {
        driver,
        child,
        writes,
        exit,
        print: (text: string) => writer.write(new TextEncoder().encode(text)),
        printError: (text: string) => errorWriter.write(new TextEncoder().encode(text)),
        endOutput: () => writer.close(),
        login: () => {
            loggedIn = true;
        },
        cancelled: () => cancelled,
    };
}

test('Claude sign-in parses a split URL and submits the code only once', async () => {
    const fake = fixture();
    const starting = fake.driver.start();
    await fake.print('If the browser did not open, visit: https://claude.com/');
    await fake.print('cai/oauth/authorize?state=placeholder\nPaste code here >');
    const signIn = await starting;
    expect(signIn.url).toBe('https://claude.com/cai/oauth/authorize?state=placeholder');
    expect(signIn.needsCode).toBe(true);
    signIn.submit('MUST_NOT_RENDER_CODE');
    expect(() => signIn.submit('MUST_NOT_RENDER_CODE')).toThrow('already submitted');
    expect(fake.writes).toEqual(['MUST_NOT_RENDER_CODE\n']);
    fake.login();
    fake.exit.resolve(0);
    await signIn.done;
    expect(JSON.stringify(signIn)).not.toContain('MUST_NOT_RENDER_CODE');
});

test('exit without login rejects without exposing process output or input', async () => {
    const fake = fixture();
    const starting = fake.driver.start();
    await fake.print('https://claude.com/oauth\n');
    const signIn = await starting;
    signIn.submit('MUST_NOT_RENDER_CODE');
    await fake.print('MUST_NOT_RENDER_CODE invalid input\n');
    fake.exit.resolve(1);
    await expect(signIn.done).rejects.toThrow('Sign-in not completed.');
});

test('cancel terminates only its own process and settles done', async () => {
    const fake = fixture();
    const starting = fake.driver.start();
    await fake.print('https://claude.com/oauth\n');
    const signIn = await starting;
    signIn.cancel();
    expect(fake.cancelled()).toBe(true);
    await expect(signIn.done).rejects.toThrow('Sign-in not completed.');
});

test('exit before a URL rejects start with a fixed error', async () => {
    const fake = fixture();
    const starting = fake.driver.start();
    fake.exit.resolve(1);
    await expect(starting).rejects.toThrow('Sign-in not completed.');
});

test('finds a sign-in URL on stderr and handles output ending without a newline', async () => {
    const stderr = fixture();
    const starting = stderr.driver.start();
    await stderr.printError('Visit https://claude.com/oauth\n');
    const signIn = await starting;
    expect(signIn.url).toBe('https://claude.com/oauth');
    stderr.login();
    stderr.exit.resolve(0);
    await signIn.done;
    const eof = fixture();
    const atEnd = eof.driver.start();
    await eof.print('https://claude.com/oauth');
    await eof.endOutput();
    const ended = await atEnd;
    expect(ended.url).toBe('https://claude.com/oauth');
    eof.login();
    eof.exit.resolve(0);
    await ended.done;
});

test('an input failure cannot put the submitted code in its error', async () => {
    const fake = fixture();
    fake.child.stdin = {
        write: (input) => {
            throw new Error(String(input));
        },
    };
    const starting = fake.driver.start();
    await fake.print('https://claude.com/oauth\n');
    const signIn = await starting;
    expect(() => signIn.submit('MUST_NOT_RENDER_CODE')).toThrow(
        'Sign-in not completed.'
    );
    signIn.cancel();
    await expect(signIn.done).rejects.toThrow('Sign-in not completed.');
});
