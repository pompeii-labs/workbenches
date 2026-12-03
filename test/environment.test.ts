import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerRegistry } from '../src/runners/registry.js';
import { PathPlan } from '../src/runtimes/remote/paths.js';
import { TransferRules } from '../src/runtimes/staging/rules.js';
import type { ResolvedWorkbench } from '../src/types.js';
import { WorkbenchEnvironment } from '../src/workbench/index.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true }))
    );
});

describe('Workbench environment overrides', () => {
    const environment = new WorkbenchEnvironment();

    test('collects repeatable assignments and splits only the first equals sign', () => {
        expect(
            environment.parse([
                '--env',
                'FIRST=one',
                '--env=SECOND=two=three',
                '--env',
                'FIRST=last',
                '--',
                '--env',
                'IGNORED=value',
            ])
        ).toEqual(
            new Map([
                ['FIRST', 'last'],
                ['SECOND', 'two=three'],
            ])
        );
    });

    test('rejects missing and malformed explicit assignments without echoing values', () => {
        expect(() => environment.parse(['--env'])).toThrow('--env requires NAME=value');
        expect(() => environment.parse(['--env', 'lowercase=secret'])).toThrow(
            '--env requires an uppercase NAME=value assignment'
        );
    });

    test('loads dotenv syntax and applies explicit, file, then inherited precedence', async () => {
        const directory = await temporaryDirectory();
        await writeFile(
            join(directory, '.env.test'),
            'export FIRST="from file"\nSECOND=file value\nUNDECLARED=ignored\n'
        );
        const overrides = await environment.load({
            envFile: '.env.test',
            cwd: directory,
            rawArgs: ['--env', 'SECOND=explicit'],
        });
        const bound = environment.bind(fixture(), overrides, {
            FIRST: 'inherited',
            SECOND: 'inherited',
            PATH: '/bin',
        });

        expect(bound).toEqual({
            FIRST: 'from file',
            SECOND: 'explicit',
            PATH: '/bin',
        });
        expect(bound.UNDECLARED).toBeUndefined();
    });

    test('rejects explicit names not supported by the Workbench', () => {
        expect(() =>
            environment.bind(
                fixture(),
                {
                    file: {},
                    explicit: new Map([['TYPO_TOKEN', 'secret']]),
                },
                {}
            )
        ).toThrow('Environment override is not supported by fixture: TYPO_TOKEN');
    });

    test('binds E2B provisioning overrides on the host but never forwards them into the sandbox', () => {
        const workbench = fixture();
        workbench.manifest.runtime = 'e2b';
        for (const overrides of [
            {
                file: { E2B_API_KEY: 'fixture-host-only-key' },
                explicit: new Map<string, string>(),
            },
            { file: {}, explicit: new Map([['E2B_API_KEY', 'fixture-host-only-key']]) },
        ]) {
            const bound = environment.bind(workbench, overrides, {});
            expect(bound.E2B_API_KEY).toBe('fixture-host-only-key');
            const paths = new PathPlan(
                {
                    workbench,
                    workspaceDirectory: '/repo',
                    environment: bound,
                    runner: { executable: 'opencode', standardInput: false },
                    assets: [],
                },
                new TransferRules('E2B')
            );
            expect(paths.environment()).not.toHaveProperty('E2B_API_KEY');
            expect(JSON.stringify(paths.environment())).not.toContain(
                'fixture-host-only-key'
            );
        }
        expect(() =>
            environment.bind(
                fixture(),
                {
                    file: {},
                    explicit: new Map([['E2B_API_KEY', 'fixture-host-only-key']]),
                },
                {}
            )
        ).toThrow('Environment override is not supported');
    });

    test('never forwards the host process basics into a sandbox', () => {
        const workbench = fixture();
        workbench.manifest.runtime = 'e2b';
        const paths = new PathPlan(
            {
                workbench,
                workspaceDirectory: '/repo',
                environment: {
                    PATH: '/opt/homebrew/bin:/usr/bin',
                    TMPDIR: '/var/folders/xy/T/',
                    SHELL: '/bin/zsh',
                    USER: 'host-user',
                    LANG: 'en_US.UTF-8',
                },
                runner: { executable: 'opencode', standardInput: false },
                assets: [],
            },
            new TransferRules('E2B')
        );
        const sandbox = paths.environment();
        for (const name of ['PATH', 'TMPDIR', 'SHELL', 'USER', 'LANG'])
            expect(sandbox).not.toHaveProperty(name);
        expect(sandbox.HOME).toBe('/tmp/workbench-home');
    });

    test('accepts provider credentials for allowed model routes', () => {
        const bound = environment.bind(
            fixture(),
            {
                file: {
                    OPENAI_API_KEY: 'from-file',
                    ANTHROPIC_API_KEY: 'not-an-allowed-route',
                },
                explicit: new Map([['OPENAI_API_KEY', 'explicit']]),
            },
            {}
        );

        expect(bound).toEqual({ OPENAI_API_KEY: 'explicit' });
        expect(bound.ANTHROPIC_API_KEY).toBeUndefined();
    });

    test('admits no runner sign-in token for any runner', () => {
        const token = { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-subscription-token' };
        const claude = fixture();
        claude.manifest = {
            ...claude.manifest,
            runner: 'claude-code',
            model: { id: 'anthropic/claude-sonnet-4-5' },
        };

        for (const workbench of [claude, fixture()]) {
            expect(
                environment.bind(workbench, { file: token, explicit: new Map() }, {})
            ).toEqual({});
            expect(() =>
                environment.bind(
                    workbench,
                    {
                        file: {},
                        explicit: new Map([
                            ['CLAUDE_CODE_OAUTH_TOKEN', 'explicit-token'],
                        ]),
                    },
                    {}
                )
            ).toThrow('Environment override is not supported');
        }
    });

    test('never forwards a runner sign-in token into a remote sandbox', () => {
        const forwarded = (runner: string, values: Record<string, string>) => {
            const workbench = fixture();
            workbench.manifest = { ...workbench.manifest, runner, runtime: 'e2b' };
            return new PathPlan(
                {
                    workbench,
                    workspaceDirectory: '/repo',
                    environment: values,
                    runner: RunnerRegistry.standard().resolve(runner).runtimeContract(),
                    assets: [],
                },
                new TransferRules('E2B')
            ).environment();
        };
        const token = { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-subscription-token' };

        for (const runner of ['claude-code', 'opencode', 'pi']) {
            expect(forwarded(runner, token)).toEqual(forwarded(runner, {}));
            expect(forwarded(runner, token)).not.toHaveProperty(
                'CLAUDE_CODE_OAUTH_TOKEN'
            );
        }
    });

    test('fails cleanly for missing and oversized environment files', async () => {
        const directory = await temporaryDirectory();
        await expect(
            environment.load({ envFile: '.env.missing', cwd: directory })
        ).rejects.toThrow('Environment file is unavailable');

        await writeFile(join(directory, '.env.large'), 'A'.repeat(1024 * 1024 + 1));
        await expect(
            environment.load({ envFile: '.env.large', cwd: directory })
        ).rejects.toThrow('Environment file exceeds 1 MiB');
    });
});

async function temporaryDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-environment-test-'));
    temporaryDirectories.push(directory);
    return directory;
}

function fixture(): ResolvedWorkbench {
    return {
        manifestPath: '/repo/.workbenches/core/workbench.yml',
        packageDirectory: '/repo/.workbenches/core',
        repositoryDirectory: '/repo',
        instructionsPath: '/repo/.workbenches/core/instructions.md',
        skills: [],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: 'fixture',
            runner: 'opencode',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {
                FIRST: { required: true },
                SECOND: { required: false },
            },
            runtime: 'local',
        },
    };
}
