import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
    AuthenticatedModelRoute,
    ModelCatalogSnapshot,
} from '../../../src/models/index.js';
import {
    CLAUDE_CODE_PROVIDER_CAPABILITIES,
    claudeCodeConnection,
} from '../../../src/runners/claude-code/connection.js';
import { claudeCodeRoute } from '../../../src/runners/claude-code/routes.js';
import { modelCatalogFixture } from '../../model-catalog-fixture.js';

const catalog: ModelCatalogSnapshot = {
    ...modelCatalogFixture,
    models: {
        ...modelCatalogFixture.models,
        'anthropic/claude-sonnet-4-5': {
            routes: {
                anthropic: 'claude-sonnet-4-5',
                openrouter: 'anthropic/claude-sonnet-4.5',
                vercel: 'anthropic/claude-sonnet-4.5',
                bedrock: 'anthropic.claude-sonnet-4-5',
            },
        },
    },
    providers: {
        ...modelCatalogFixture.providers,
        vercel: { env: ['AI_GATEWAY_API_KEY'] },
        bedrock: { env: ['AWS_ACCESS_KEY_ID'] },
    },
};

const anthropic: AuthenticatedModelRoute = {
    provider: 'anthropic',
    nativeProvider: 'anthropic',
    nativeModel: 'claude-sonnet-4-5',
};

const candidates = (['anthropic', 'openrouter', 'vercel', 'bedrock'] as const).flatMap(
    (provider) =>
        claudeCodeConnection.candidates(
            {
                provider,
                model:
                    catalog.models['anthropic/claude-sonnet-4-5']?.routes[provider] ??
                    '',
                value: provider,
            },
            catalog
        )
);

describe('Claude Code connection', () => {
    test('reaches Anthropic by key or subscription and the gateways by key', () => {
        expect(claudeCodeConnection.capabilities(catalog)).toEqual({
            anthropic: [{ native_provider: 'anthropic', auth: ['api', 'oauth'] }],
            openrouter: [{ native_provider: 'openrouter', auth: ['api'] }],
            vercel: [{ native_provider: 'vercel', auth: ['api'] }],
        });
        expect(CLAUDE_CODE_PROVIDER_CAPABILITIES).toEqual(
            claudeCodeConnection.capabilities(catalog)
        );
    });

    test('offers each catalog route of its providers with the provider-native model', () => {
        expect(candidates).toEqual([
            anthropic,
            {
                provider: 'openrouter',
                nativeProvider: 'openrouter',
                nativeModel: 'anthropic/claude-sonnet-4.5',
                authenticationMethod: 'api',
            },
            {
                provider: 'vercel',
                nativeProvider: 'vercel',
                nativeModel: 'anthropic/claude-sonnet-4.5',
                authenticationMethod: 'api',
            },
        ]);
    });

    const status = (fields: Record<string, unknown>) =>
        JSON.stringify({
            apiProvider: 'firstParty',
            email: 'person@example.com',
            ...fields,
        });

    test.each([
        [{ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }, 'oauth'],
        [{ loggedIn: true, authMethod: 'oauth_token' }, 'oauth'],
        [
            {
                loggedIn: true,
                authMethod: 'api_key',
                apiKeySource: '/login managed key',
            },
            'api',
        ],
    ])('authenticates the Anthropic route of %j as %s', (fields, method) => {
        expect(
            claudeCodeConnection.probe.authenticated(status(fields), candidates)
        ).toEqual([{ ...anthropic, authenticationMethod: method }]);
    });

    test.each([
        [{ loggedIn: false, authMethod: 'none' }],
        [{ loggedIn: true, authMethod: 'claude.ai', subscriptionType: null }],
        [{ loggedIn: true, authMethod: 'third_party' }],
        [{ loggedIn: true, authMethod: 'api_key_helper' }],
        [{ loggedIn: 'true', authMethod: 'claude.ai', subscriptionType: 'max' }],
    ])('authenticates nothing for %j', (fields) => {
        expect(
            claudeCodeConnection.probe.authenticated(status(fields), candidates)
        ).toEqual([]);
    });

    test('reads the status object out of surrounding output and ignores garbage', () => {
        const listing = `warning: update available\n${status({
            loggedIn: true,
            authMethod: 'claude.ai',
            subscriptionType: 'max',
        })}\n`;
        expect(claudeCodeConnection.probe.authenticated(listing, candidates)).toEqual([
            { ...anthropic, authenticationMethod: 'oauth' },
        ]);
        expect(
            claudeCodeConnection.probe.authenticated('{not json}', candidates)
        ).toEqual([]);
        // A login never authenticates a gateway, which needs its own key.
        expect(
            claudeCodeConnection.probe.authenticated(
                status({ loggedIn: true, authMethod: 'api_key' }),
                candidates.filter((candidate) => candidate.provider !== 'anthropic')
            )
        ).toEqual([]);
    });

    test('declares the native login command and probe behavior', () => {
        expect(claudeCodeConnection.manualSignIn).toBe('Run claude auth login');
        expect(claudeCodeConnection.probe.failsClosed).toBe(false);
        expect(claudeCodeConnection.packagedProviders).toBe(false);
    });

    describe('probe command', () => {
        const root = mkdtemp('/tmp/b3-probe-');
        afterAll(async () => rm(await root, { recursive: true, force: true }));

        async function probe(code: number): Promise<number> {
            const bin = join(await root, String(code));
            await mkdir(bin);
            await writeFile(
                join(bin, 'claude'),
                `#!/bin/sh\necho '{"loggedIn":false}'\nexit ${code}\n`,
                { mode: 0o755 }
            );
            const [command, ...args] = claudeCodeConnection.probe.command;
            const child = Bun.spawn([command as string, ...args], {
                env: { PATH: `${bin}:/usr/bin:/bin` },
                stdout: 'ignore',
            });
            return child.exited;
        }

        test('treats a logged-out status as an answer and other failures as failures', async () => {
            expect(await probe(0)).toBe(0);
            expect(await probe(1)).toBe(0);
            expect(await probe(2)).not.toBe(0);
        });
    });
});

describe('Claude Code routes', () => {
    const base = {
        environment: {},
        keys: ['ANTHROPIC_API_KEY'],
        configDirectory: '/session/claude-code',
    };

    test('an Anthropic key is a metered route that never reads a login', () => {
        for (const runtime of ['local', 'docker', 'e2b', 'daytona']) {
            expect(
                claudeCodeRoute({
                    ...base,
                    provider: 'anthropic',
                    runtime,
                    environment: { ANTHROPIC_API_KEY: ' anthropic-key ' },
                })
            ).toEqual({
                environment: { ANTHROPIC_API_KEY: 'anthropic-key' },
                billing: 'metered',
                secureStorageDirectory: '/session/claude-code',
            });
        }
    });

    test('a Console login in the login place, or one never reported, is metered', () => {
        for (const authenticationMethod of ['api', undefined]) {
            expect(
                claudeCodeRoute({
                    ...base,
                    provider: 'anthropic',
                    runtime: 'local',
                    credentialRoot: '/home/person/.workbench/logins',
                    ...(authenticationMethod ? { authenticationMethod } : {}),
                })
            ).toEqual({
                environment: {},
                billing: 'metered',
                secureStorageDirectory: '/home/person/.workbench/logins/claude',
            });
        }
    });

    test("reads the person's login in the sign-ins a host named, on either runtime", () => {
        for (const [runtime, credentialRoot] of [
            ['local', '/worker/members/mem_1/.local/share'],
            ['docker', '/workbench-credentials'],
        ] as const)
            expect(
                claudeCodeRoute({
                    ...base,
                    provider: 'anthropic',
                    runtime,
                    credentialRoot,
                    authenticationMethod: 'oauth',
                })
            ).toEqual({
                environment: {},
                billing: 'subscription',
                secureStorageDirectory: `${credentialRoot}/claude`,
            });
        // A key still never reads it, and a gateway never sees it.
        expect(
            claudeCodeRoute({
                ...base,
                provider: 'anthropic',
                runtime: 'docker',
                credentialRoot: '/workbench-credentials',
                environment: { ANTHROPIC_API_KEY: 'anthropic-key' },
            }).secureStorageDirectory
        ).toBe('/session/claude-code');
    });

    test("a runtime without a login place needs a key, never the person's own login", () => {
        for (const runtime of ['local', 'docker', 'e2b', 'daytona']) {
            expect(() =>
                claudeCodeRoute({
                    ...base,
                    provider: 'anthropic',
                    runtime,
                    environment: { CLAUDE_CODE_OAUTH_TOKEN: 'ignored-token' },
                    authenticationMethod: 'oauth',
                })
            ).toThrow(
                `Claude Code on the ${runtime} runtime needs ANTHROPIC_API_KEY or a sign-in`
            );
        }
    });

    test.each([
        [
            'openrouter',
            'OPENROUTER_API_KEY',
            'https://openrouter.ai/api',
            // OpenRouter reports what it charged, so its key reads each charge.
            { billing: 'charged', openRouterKey: 'gateway-key' } as const,
        ],
        [
            'vercel',
            'AI_GATEWAY_API_KEY',
            'https://ai-gateway.vercel.sh/claude-code',
            { billing: 'metered' } as const,
        ],
    ])(
        '%s is a gateway behind the Anthropic base URL',
        (provider, key, url, billing) => {
            for (const runtime of ['local', 'e2b']) {
                expect(
                    claudeCodeRoute({
                        ...base,
                        provider,
                        runtime,
                        keys: [key],
                        environment: {
                            [key]: 'gateway-key',
                            ANTHROPIC_API_KEY: 'unused',
                        },
                    })
                ).toEqual({
                    environment: {
                        ANTHROPIC_BASE_URL: url,
                        ANTHROPIC_AUTH_TOKEN: 'gateway-key',
                        ANTHROPIC_API_KEY: '',
                    },
                    ...billing,
                    secureStorageDirectory: '/session/claude-code',
                });
            }
            expect(() =>
                claudeCodeRoute({ ...base, provider, runtime: 'local', keys: [key] })
            ).toThrow(`Claude Code needs ${key} for the ${provider} route`);
        }
    );

    test('refuses a provider it cannot reach', () => {
        expect(() =>
            claudeCodeRoute({ ...base, provider: 'bedrock', runtime: 'local' })
        ).toThrow('Claude Code cannot reach model provider bedrock');
    });
});
