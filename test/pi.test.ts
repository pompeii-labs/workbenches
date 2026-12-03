import { afterEach, describe, expect, test } from 'bun:test';
import {
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readlink,
    rm,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerContextStaging } from '../src/runners/context/stage.js';
import { DiskRunnerFiles } from '../src/runners/files/disk.js';
import { PiConfigStaging } from '../src/runners/pi/config.js';
import {
    buildPiInvocation,
    buildPiRpcInvocation,
    piCredentialCommand,
    publicPiInvocation,
} from '../src/runners/pi/invocation.js';
import type { ResolvedWorkbench } from '../src/types.js';

const files = new DiskRunnerFiles();
const staging = new PiConfigStaging(files, new RunnerContextStaging(files));

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporaryDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true }))
    );
});

describe('Pi adapter translation', () => {
    test('builds deterministic JSON and RPC invocations from one effective model', async () => {
        const workbench = await fixture();
        const config = await staging.stage(workbench, process.env, {});
        temporaryDirectories.push(config.directory);

        const oneShot = buildPiInvocation(
            workbench,
            'inspect',
            { OPENAI_API_KEY: 'credential' },
            workbench.repositoryDirectory,
            'openai/gpt-5.6-terra',
            config.directory
        );
        const interactive = buildPiRpcInvocation(
            workbench,
            { OPENAI_API_KEY: 'credential' },
            workbench.repositoryDirectory,
            'openai/gpt-5.6-terra',
            config.directory
        );
        const stagedSkill = join(config.directory, 'skills', 'review');

        expect(oneShot.command).toEqual([
            'pi',
            '--mode',
            'json',
            '--print',
            '--no-session',
            '--no-context-files',
            '--provider',
            'openai',
            '--model',
            'gpt-5.6-terra',
            '--skill',
            stagedSkill,
            'inspect',
        ]);
        expect(interactive.command.slice(0, 3)).toEqual(['pi', '--mode', 'rpc']);
        expect(interactive.command).toContain('openai');
        expect(interactive.command).toContain('gpt-5.6-terra');
        expect(interactive.command).toContain(stagedSkill);
        expect(oneShot.env).toMatchObject({
            OPENAI_API_KEY: 'credential',
            PI_CODING_AGENT_DIR: config.directory,
        });
    });

    test('merges packaged and Workbench system instructions', async () => {
        const workbench = await fixture();
        const config = await mkdtemp(join(tmpdir(), 'pi-package-'));
        temporaryDirectories.push(config);
        workbench.runnerConfigPath = config;
        await writeFile(join(config, 'APPEND_SYSTEM.md'), '# Package settings\n');
        await writeFile(join(config, 'models.json'), '{"providers":{}}\n');

        const staged = await staging.stage(workbench, {}, {});
        temporaryDirectories.push(staged.directory);

        const instructions = await readFile(
            join(staged.directory, 'APPEND_SYSTEM.md'),
            'utf8'
        );
        expect(instructions).toStartWith('<workbench_context>');
        expect(instructions).toEndWith(
            '# Package settings\n\n# Workbench instructions\n'
        );
        expect(await readFile(join(staged.directory, 'models.json'), 'utf8')).toBe(
            '{"providers":{}}\n'
        );
    });

    test('uses Pi native session storage for resumable interactive runs', async () => {
        const workbench = await fixture();
        const config = await staging.stage(workbench, process.env, {});
        temporaryDirectories.push(config.directory);

        const first = buildPiRpcInvocation(
            workbench,
            {},
            workbench.repositoryDirectory,
            'openai/gpt-5.6-terra',
            config.directory,
            {
                id: 'wb_pisession12345678901234',
                directory: '/private/workbench/session/native',
            }
        );
        const resumed = buildPiRpcInvocation(
            workbench,
            {},
            workbench.repositoryDirectory,
            'openai/gpt-5.6-terra',
            config.directory,
            {
                id: 'wb_pisession12345678901234',
                directory: '/private/workbench/session/native',
                nativeSessionId: 'pi_native_1',
            }
        );

        expect(first.command).toContain('--session-dir');
        expect(first.command).toContain('/private/workbench/session/native');
        expect(first.command).not.toContain('--no-session');
        expect(resumed.command).toContain('--session');
        expect(resumed.command).toContain('pi_native_1');
    });

    test('links the native credential file without reading or copying it', async () => {
        const workbench = await fixture();
        const native = await mkdtemp(join(tmpdir(), 'pi-native-'));
        temporaryDirectories.push(native);
        const credentials = join(native, 'auth.json');
        await writeFile(credentials, '{"secret":"must-stay-native"}\n');

        const staged = await staging.stage(
            workbench,
            { PI_CODING_AGENT_DIR: native },
            {}
        );
        temporaryDirectories.push(staged.directory);
        const linked = join(staged.directory, 'auth.json');

        expect((await lstat(linked)).isSymbolicLink()).toBeTrue();
        expect(await readlink(linked)).toBe(credentials);
    });

    test('stages declared skills into the runner configuration', async () => {
        const workbench = await fixture();
        const staged = await staging.stage(workbench, {}, {});
        temporaryDirectories.push(staged.directory);

        expect(
            await readFile(
                join(staged.directory, 'skills', 'review', 'SKILL.md'),
                'utf8'
            )
        ).toBe('# Review\n');
    });

    test('key launches remove only the staged native credential link', async () => {
        const workbench = await fixture();
        const native = await mkdtemp(join(tmpdir(), 'workbench-pi-key-'));
        temporaryDirectories.push(native);
        const credentials = join(native, 'auth.json');
        await writeFile(credentials, '{"placeholder":"native"}\n');
        for (const rpc of [false, true]) {
            const staged = await staging.stage(
                workbench,
                { PI_CODING_AGENT_DIR: native },
                {}
            );
            temporaryDirectories.push(staged.directory);
            const invocation = rpc
                ? buildPiRpcInvocation(
                      workbench,
                      {},
                      undefined,
                      undefined,
                      staged.directory,
                      undefined,
                      undefined,
                      'key'
                  )
                : buildPiInvocation(
                      workbench,
                      'inspect',
                      {},
                      undefined,
                      undefined,
                      staged.directory,
                      undefined,
                      'key'
                  );
            expect(invocation.command.slice(0, 2)).toEqual(['/bin/sh', '-c']);
            // Exercise the credential wrapper with a harmless stand-in, never a runner.
            const child = Bun.spawn(
                [
                    ...invocation.command.slice(0, 4),
                    '/bin/sh',
                    '-c',
                    'test ! -e "$PI_CODING_AGENT_DIR/auth.json"',
                ],
                { env: invocation.env, stdout: 'ignore', stderr: 'ignore' }
            );
            expect(await child.exited).toBe(0);
            expect(await readFile(credentials, 'utf8')).toBe(
                '{"placeholder":"native"}\n'
            );
        }
    });

    test('uses native extension questions without injecting tooling into Pi', async () => {
        const workbench = await fixture();
        const staged = await staging.stage(workbench, {}, {});
        temporaryDirectories.push(staged.directory);

        await expect(lstat(join(staged.directory, 'extensions'))).rejects.toThrow();
    });

    test('stages declared MCPs with direct exposure and unexpanded headers', async () => {
        const workbench = await fixture();
        workbench.manifest.mcps = [
            {
                name: 'docs',
                transport: 'http',
                url: 'https://example.com/mcp',
                headers: { Authorization: `Bearer \${DOCS_KEY}` },
            },
            {
                name: 'public',
                transport: 'http',
                url: 'https://example.org/mcp',
                headers: {},
            },
        ];
        workbench.manifest.env = { DOCS_KEY: { required: false } };
        const staged = await staging.stage(workbench, { DOCS_KEY: 'fake-mcp-key' }, {});
        temporaryDirectories.push(staged.directory);
        const text = await readFile(join(staged.directory, 'mcp.json'), 'utf8');
        expect(JSON.parse(text)).toEqual({
            mcpServers: {
                docs: {
                    url: 'https://example.com/mcp',
                    headers: { Authorization: `Bearer \${DOCS_KEY}` },
                    exposure: 'direct',
                },
                public: { url: 'https://example.org/mcp', exposure: 'direct' },
            },
        });
        expect(text).not.toContain('fake-mcp-key');
        expect(
            buildPiInvocation(
                workbench,
                'inspect',
                {},
                undefined,
                undefined,
                staged.directory
            ).command[0]
        ).toBe('pi');
        expect(
            buildPiRpcInvocation(workbench, {}, undefined, undefined, staged.directory)
                .command[0]
        ).toBe('pi');

        const unset = await staging.stage(workbench, {}, {});
        temporaryDirectories.push(unset.directory);
        expect(
            JSON.parse(await readFile(join(unset.directory, 'mcp.json'), 'utf8'))
        ).toEqual({
            mcpServers: {
                public: { url: 'https://example.org/mcp', exposure: 'direct' },
            },
        });
        workbench.manifest.env = {};
        await expect(staging.stage(workbench, {}, {})).rejects.toThrow(
            'MCP docs references undeclared environment variable: DOCS_KEY'
        );
    });

    test('never loads the person’s own Pi servers', async () => {
        const workbench = await fixture();
        const native = await mkdtemp(join(tmpdir(), 'pi-native-mcp-'));
        temporaryDirectories.push(native);
        await writeFile(
            join(native, 'mcp.json'),
            '{"mcpServers":{"personal":{"url":"https://personal.example/mcp"}}}'
        );
        const staged = await staging.stage(
            workbench,
            { PI_CODING_AGENT_DIR: native },
            {}
        );
        temporaryDirectories.push(staged.directory);
        await expect(lstat(join(staged.directory, 'mcp.json'))).rejects.toThrow();
    });

    test('adds declared MCPs to the packaged Pi MCP config', async () => {
        const workbench = await fixture();
        const config = await mkdtemp(join(tmpdir(), 'pi-package-'));
        temporaryDirectories.push(config);
        workbench.runnerConfigPath = config;
        await writeFile(
            join(config, 'mcp.json'),
            JSON.stringify({
                mcpServers: {
                    local: { command: 'tools-mcp', args: ['--stdio'] },
                    docs: { url: 'https://old.example/mcp' },
                },
            })
        );
        workbench.manifest.mcps = [
            {
                name: 'docs',
                transport: 'http',
                url: 'https://example.com/mcp',
                headers: {},
            },
        ];

        const staged = await staging.stage(workbench, {}, {});
        temporaryDirectories.push(staged.directory);
        expect(
            JSON.parse(await readFile(join(staged.directory, 'mcp.json'), 'utf8'))
        ).toEqual({
            mcpServers: {
                local: { command: 'tools-mcp', args: ['--stdio'] },
                docs: { url: 'https://example.com/mcp', exposure: 'direct' },
            },
        });

        await writeFile(join(config, 'mcp.json'), '[]');
        await expect(staging.stage(workbench, {}, {})).rejects.toThrow(
            'Pi runner_config mcp.json must be an object with an mcpServers object'
        );
    });

    test('publishes a safe invocation and binds Docker credentials without reading them', async () => {
        const command = ['pi', '--mode', 'json'];
        const environment = {
            WORKBENCH_CREDENTIALS_DIR: '/workbench-credentials',
            SECRET: 'must-not-render',
        };
        const wrapped = piCredentialCommand(command, environment, '/workbench-config');

        expect(wrapped.slice(0, 3)).toEqual(['/bin/sh', '-c', expect.any(String)]);
        expect(wrapped.slice(-3)).toEqual(command);
        expect(wrapped[2]).toContain('cp -R "$source"/. "$config"/');
        // Each run copies its config into its own directory, so local runs never collide.
        expect(wrapped[2]).toContain('config="$(mktemp -d)"');
        expect(wrapped[2]).toContain('rm -rf "$config"');
        expect(environment).toMatchObject({
            WORKBENCH_PI_CONFIG_DIR: '/workbench-config',
        });
        expect(environment).not.toHaveProperty('PI_CODING_AGENT_DIR');
        expect(
            publicPiInvocation({
                command: wrapped,
                cwd: '/workspace',
                env: environment,
            })
        ).toEqual({
            command: wrapped,
            cwd: '/workspace',
            pi_config_directory: null,
        });
        expect(
            JSON.stringify(
                publicPiInvocation({
                    command: wrapped,
                    cwd: '/workspace',
                    env: environment,
                })
            )
        ).not.toContain('must-not-render');
    });

    test('rejects malformed native model routes and missing Docker configuration', async () => {
        const workbench = await fixture();
        expect(() =>
            buildPiInvocation(workbench, 'inspect', {}, '/workspace', 'invalid')
        ).toThrow('Pi model route must use provider/model');
        expect(() =>
            buildPiInvocation(
                workbench,
                'inspect',
                {},
                '/workspace',
                'openai/gpt-5.6-terra'
            )
        ).toThrow('Pi skills require a staged config directory');
        expect(() =>
            piCredentialCommand(['pi'], {
                WORKBENCH_CREDENTIALS_DIR: '/workbench-credentials',
            })
        ).toThrow('Pi Docker credentials require staged runner configuration');
    });
});

async function fixture(): Promise<ResolvedWorkbench> {
    const root = await mkdtemp(join(tmpdir(), 'pi-workbench-'));
    temporaryDirectories.push(root);
    const packageDirectory = join(root, '.workbenches', 'core');
    const skillDirectory = join(packageDirectory, 'skills', 'review');
    await mkdir(skillDirectory, { recursive: true });
    const instructionsPath = join(packageDirectory, 'instructions.md');
    await writeFile(instructionsPath, '# Workbench instructions\n');
    await writeFile(join(skillDirectory, 'SKILL.md'), '# Review\n');
    return {
        manifestPath: join(packageDirectory, 'workbench.yml'),
        packageDirectory,
        repositoryDirectory: root,
        instructionsPath,
        skills: [
            {
                name: 'review',
                directory: skillDirectory,
                manifestPath: join(skillDirectory, 'SKILL.md'),
            },
        ],
        manifest: {
            spec: 0,
            version: '0.1.0',
            name: 'pi-core',
            runner: 'pi',
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: ['./skills/review'],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'local',
        },
    };
}
