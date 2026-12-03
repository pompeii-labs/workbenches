import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runnerEnvironment } from '../../src/auth/environment.js';
import { AuthenticationRequiredError } from '../../src/auth/error.js';
import { AuthKeys } from '../../src/auth/keys.js';
import { RunAuth } from '../../src/auth/run.js';
import type { PreparedRunner } from '../../src/runners/runner.js';
import type { PreparedRuntime } from '../../src/runtimes/contracts.js';
import type { ResolvedWorkbench } from '../../src/types.js';

const homes: string[] = [];
afterEach(async () => {
    await Promise.all(
        homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))
    );
});

function fixture(
    environment: Record<string, string | undefined>,
    listing = '',
    home?: string
) {
    const workbench: ResolvedWorkbench = {
        manifestPath: '/package/workbench.yml',
        packageDirectory: '/package',
        repositoryDirectory: '/repo',
        instructionsPath: '/package/instructions.md',
        skills: [],
        manifest: {
            spec: 0,
            name: 'fixture',
            version: '0.1.0',
            runner: 'opencode',
            model: {
                id: 'openai/gpt-5.6-terra',
                routes: [
                    { provider: 'anthropic', model: 'deployment' },
                    { provider: 'openrouter' },
                    { provider: 'openai' },
                ],
            },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'local',
        },
    };
    const runtime: PreparedRuntime = {
        name: 'local',
        nativeAuthentication: 'persistent',
        workbench,
        workspaceDirectory: '/repo',
        environment: { ...environment },
        workspaces: [],
        pathFor: (path) => path,
        preflight: async () => {
            throw new Error('unused');
        },
        execute: async (invocation) => {
            expect(invocation.env.OPENAI_API_KEY).toBeUndefined();
            expect(invocation.env.OPENROUTER_API_KEY).toBeUndefined();
            return { code: 0, stdout: listing, stderr: '' };
        },
        interact: async () => 0,
        launch: () => ({ exited: Promise.resolve(0) }),
        launchSession: () => ({ exited: Promise.resolve(0) }),
        launchService: () => ({
            process: { exited: Promise.resolve(0) },
            resolveUrl: async (url) => url,
        }),
        cancel: () => {},
        cleanup: async () => {},
    };
    const runner: PreparedRunner = {
        name: 'opencode',
        failureLabel: 'OpenCode',
        assets: [],
        build: () => ({ command: [], cwd: '/repo', env: {} }),
        native: (runtime, command) => ({
            command,
            cwd: '/repo',
            env: { ...runtime.environment },
        }),
        publicInvocation: () => ({}),
        events: () => ({
            consume: () => ({ events: [] }),
            summary: () => ({ finalText: '', turnCompleted: false }),
        }),
        startSession: async () => {
            throw new Error('unused');
        },
        cleanup: async () => {},
    };
    return {
        resolver: new RunAuth({
            workbench,
            runtime,
            runner,
            environment,
            ...(home ? { home } : {}),
        }),
        runtime,
        workbench,
    };
}

test('native sign-in precedes every key and receives no model key', async () => {
    const { resolver, runtime } = fixture(
        {
            OPENAI_API_KEY: 'placeholder-maker',
            OPENROUTER_API_KEY: 'placeholder-router',
        },
        '● OpenAI oauth'
    );
    expect(await resolver.resolve()).toMatchObject({
        kind: 'native',
        provider: 'openai',
        authenticationMethod: 'oauth',
    });
    expect(runtime.environment).toEqual({});
});

test('runner-owned API credentials are native authentication without provider variables', async () => {
    const { resolver, runtime } = fixture(
        { OPENAI_API_KEY: 'placeholder-inherited-key' },
        '● OpenAI api'
    );
    expect(await resolver.resolve('native')).toMatchObject({
        kind: 'native',
        authenticationMethod: 'api',
        configuration: { authenticationKind: 'native', authenticationMethod: 'api' },
    });
    expect(runtime.environment.OPENAI_API_KEY).toBeUndefined();
});

test('maker key precedes OpenRouter and declared alternatives', async () => {
    const { resolver, runtime } = fixture({
        OPENAI_API_KEY: 'placeholder-maker',
        OPENROUTER_API_KEY: 'placeholder-router',
        ANTHROPIC_API_KEY: 'placeholder-other',
    });
    expect(await resolver.resolve()).toMatchObject({
        kind: 'key',
        provider: 'openai',
        variable: 'OPENAI_API_KEY',
    });
    expect(runtime.environment).toEqual({ OPENAI_API_KEY: 'placeholder-maker' });
});

test('OpenRouter precedes other declared routes', async () => {
    expect(
        await fixture({
            OPENROUTER_API_KEY: 'placeholder-router',
            ANTHROPIC_API_KEY: 'placeholder-other',
        }).resolver.resolve()
    ).toMatchObject({ kind: 'key', provider: 'openrouter' });
});

test('uses another declared route when native, maker and OpenRouter are missing', async () => {
    expect(
        await fixture({ ANTHROPIC_API_KEY: 'placeholder-other' }).resolver.resolve()
    ).toMatchObject({ kind: 'key', provider: 'anthropic' });
});

test('explicit provider uses exactly that key even with a native login', async () => {
    expect(
        await fixture(
            { OPENROUTER_API_KEY: 'placeholder-router' },
            '● OpenAI oauth'
        ).resolver.resolve('openrouter')
    ).toMatchObject({ kind: 'key', provider: 'openrouter' });
});

test('explicit native and explicit missing keys never fall back', async () => {
    await expect(
        fixture({ OPENAI_API_KEY: 'placeholder-key' }).resolver.resolve('native')
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    await expect(
        fixture({ OPENAI_API_KEY: 'placeholder-key' }).resolver.resolve('openrouter')
    ).rejects.toThrow('wb auth key');
    await expect(fixture({}).resolver.resolve()).rejects.toBeInstanceOf(
        AuthenticationRequiredError
    );
});

test('refuses auth outside the declared routes', async () => {
    await expect(fixture({}).resolver.resolve('vercel')).rejects.toThrow(
        'does not allow auth vercel'
    );
});

for (const name of ['e2b', 'daytona']) {
    test(`${name} never probes native and rejects explicit native before execution`, async () => {
        const { resolver, runtime } = fixture(
            { OPENAI_API_KEY: 'placeholder-key' },
            '● OpenAI oauth'
        );
        Object.defineProperty(runtime, 'name', { value: name });
        runtime.execute = async () => {
            throw new Error('Native probe must not run');
        };
        expect(await resolver.resolve()).toMatchObject({ kind: 'key' });
        await expect(resolver.resolve('native')).rejects.toThrow(
            'Native sign-in in a sandbox is a workbenches.dev feature. Use a key: wb auth key <provider>.'
        );
    });
}

test('shared environment filter admits basics and declared names only', () => {
    expect(
        runnerEnvironment(
            {
                PATH: '/bin',
                HOME: '/home',
                LC_ALL: 'C',
                https_proxy: 'placeholder-proxy',
                DECLARED: 'placeholder-declared',
                OPENAI_API_KEY: 'placeholder-key',
                UNRELATED_SECRET: 'placeholder-unrelated',
                NODE_OPTIONS: '--bad',
            },
            ['DECLARED'],
            'OPENAI_API_KEY'
        )
    ).toEqual({
        PATH: '/bin',
        HOME: '/home',
        LC_ALL: 'C',
        https_proxy: 'placeholder-proxy',
        DECLARED: 'placeholder-declared',
        OPENAI_API_KEY: 'placeholder-key',
    });
});

test('resolves a stored key and lets the invocation environment override it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-auth-'));
    homes.push(home);
    new AuthKeys(home).save('OPENAI_API_KEY', 'placeholder-stored-key');
    const stored = fixture({}, '', home);
    expect(await stored.resolver.resolve('openai')).toMatchObject({
        kind: 'key',
        variable: 'OPENAI_API_KEY',
    });
    expect(stored.runtime.environment.OPENAI_API_KEY).toBe('placeholder-stored-key');
    const inherited = fixture({ OPENAI_API_KEY: 'placeholder-env-key' }, '', home);
    const selected = await inherited.resolver.resolve('openai');
    expect(inherited.runtime.environment.OPENAI_API_KEY).toBe('placeholder-env-key');
    expect(JSON.stringify(selected)).not.toContain('placeholder-env-key');
    expect(JSON.stringify(await inherited.resolver.inspect('openai'))).not.toContain(
        'placeholder-stored-key'
    );
});

test('keeps delegated native sign-in on the runner that owns it', async () => {
    const { workbench, runtime, resolver } = fixture({
        ANTHROPIC_API_KEY: 'placeholder-key',
    });
    workbench.manifest.model = {
        id: 'anthropic/claude-sonnet-4-5',
        routes: [{ provider: 'anthropic' }],
    };
    runtime.execute = async (invocation) => ({
        code: 0,
        stdout: invocation.command.join(' ').includes('claude auth status')
            ? JSON.stringify({
                  loggedIn: true,
                  authMethod: 'claude.ai',
                  subscriptionType: 'max',
              })
            : '[]',
        stderr: '',
    });
    expect(await resolver.resolve('native')).toMatchObject({
        kind: 'native',
        provider: 'anthropic',
        nativeProvider: 'claude-agent',
        authenticationMethod: 'oauth',
    });
    expect(runtime.environment.ANTHROPIC_API_KEY).toBeUndefined();
});
