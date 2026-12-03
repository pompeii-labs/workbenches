import { expect, test } from 'bun:test';
import type {
    AuthOption,
    NativeSignIn,
    ResolvedAuth,
} from '../../src/auth/contracts.js';
import { AuthenticationRequiredError } from '../../src/auth/error.js';
import { PendingAuthentication } from '../../src/auth/pending.js';
import { RunEvents, type WorkbenchEvent } from '../../src/runs/events.js';
import { fixtureConfiguration, fixtureWorkbench } from '../runners/opencode/fixture.js';

function fixture() {
    let time = new Date('2026-09-01T00:00:00.000Z');
    let ready = false;
    let cancelled = false;
    const done = Promise.withResolvers<void>();
    const writes: string[] = [];
    const choices: Array<[string | undefined, 'key' | undefined]> = [];
    const configuration = fixtureConfiguration(fixtureWorkbench('/package', '/repo'));
    const selected: ResolvedAuth = {
        kind: 'native',
        provider: 'openai',
        nativeProvider: 'openai',
        authenticationMethod: 'oauth',
        configuration,
    };
    const events: WorkbenchEvent[] = [];
    const options: AuthOption[] = [
        { kind: 'native', runner: 'opencode' },
        { kind: 'key', provider: 'openai', variable: 'OPENAI_API_KEY' },
    ];
    const signIn: NativeSignIn = {
        url: 'https://auth.example/device',
        needsCode: true,
        done: done.promise,
        submit: (code) => {
            writes.push(code);
            ready = true;
            done.resolve();
        },
        cancel: () => {
            cancelled = true;
        },
    };
    const resolver = {
        options: () => options,
        signIn: async () => signIn,
        resolve: async (auth?: string, kind?: 'key') => {
            choices.push([auth, kind]);
            if (!ready) throw new AuthenticationRequiredError('Missing');
            return kind === 'key'
                ? { ...selected, kind: 'key' as const, variable: 'OPENAI_API_KEY' }
                : selected;
        },
    };
    const pending = new PendingAuthentication(
        resolver,
        new RunEvents({
            runId: 'wb_abcdefghijklmnopqrst',
            runner: 'opencode',
            onEvent: (event) => {
                events.push(event);
            },
        }),
        undefined,
        () => time
    );
    return {
        pending,
        events,
        writes,
        choices,
        options,
        ready: () => {
            ready = true;
        },
        advance: () => {
            time = new Date(time.getTime() + 30 * 60_000);
        },
        cancelled: () => cancelled,
    };
}

test('native answers retain the request ID and never emit a submitted code', async () => {
    const f = fixture();
    const waiting = f.pending.wait();
    await f.pending.answer('native');
    expect(
        f.events.filter((event) => event.type === 'authentication.requested')
    ).toHaveLength(2);
    expect(f.events[1]?.data).toMatchObject({
        request_id: f.pending.id,
        sign_in: { needs_code: true },
    });
    await f.pending.answer('MUST_NOT_RENDER_SIGNIN_CODE');
    expect((await waiting).kind).toBe('native');
    expect(f.choices).toEqual([['native', undefined]]);
    expect(f.writes).toEqual(['MUST_NOT_RENDER_SIGNIN_CODE']);
    expect(JSON.stringify(f.events)).not.toContain('MUST_NOT_RENDER_SIGNIN_CODE');
});

test('retry rechecks keys and does not switch to native', async () => {
    const f = fixture();
    const waiting = f.pending.wait();
    await f.pending.answer('retry');
    f.ready();
    await f.pending.answer('retry');
    expect((await waiting).kind).toBe('key');
    expect(f.choices).toEqual([
        [undefined, 'key'],
        [undefined, 'key'],
    ]);
});

test('expiry uses the injected clock and cancels an open sign-in', async () => {
    const f = fixture();
    const waiting = f.pending.wait();
    await f.pending.answer('native');
    f.advance();
    await expect(f.pending.answer('MUST_NOT_RENDER_SIGNIN_CODE')).rejects.toThrow(
        'no longer pending'
    );
    await expect(waiting).rejects.toThrow('Sign-in not completed.');
    expect(f.cancelled()).toBeTrue();
    expect(f.writes).toEqual([]);
});

test('unoffered and unknown answers cannot start native sign-in', async () => {
    const f = fixture();
    f.options.splice(0, 1);
    const waiting = f.pending.wait();
    await expect(f.pending.answer('native')).rejects.toThrow('not offered');
    await expect(f.pending.answer('unknown')).rejects.toThrow('Answer native or retry');
    f.pending.cancel();
    await expect(waiting).rejects.toBeInstanceOf(AuthenticationRequiredError);
});

test('a request whose injected deadline has elapsed fails without an answer', async () => {
    const f = fixture();
    f.advance();
    await expect(f.pending.wait()).rejects.toThrow('Sign-in not completed.');
});
