import { describe, expect, test } from 'bun:test';

import { RunnerRegistry } from '../../src/runners/registry.js';
import { DockerCredentialMount } from '../../src/runtimes/docker/credentials.js';
import { PathPlan } from '../../src/runtimes/remote/paths.js';
import { TransferRules } from '../../src/runtimes/staging/rules.js';
import type { ResolvedWorkbench } from '../../src/types.js';

/** The variable that points each runner at its mounted credential store, if it has one. */
const credentialVariables: Record<string, string | undefined> = {
    opencode: 'XDG_DATA_HOME',
    pi: 'WORKBENCH_CREDENTIALS_DIR',
    'claude-code': 'WORKBENCH_CREDENTIALS_DIR',
};
const variables = Object.values(credentialVariables).filter(
    (variable): variable is string => Boolean(variable)
);

describe('runner credential environment', () => {
    const runners = RunnerRegistry.standard().list();

    test('names the credential variable of every registered runner', () => {
        expect(runners.map((runner) => runner.name)).toEqual(
            Object.keys(credentialVariables)
        );
    });

    for (const runner of runners) {
        const variable = credentialVariables[runner.name];

        test(`points ${runner.name} at its mounted login place`, () => {
            const mount = new DockerCredentialMount(
                '/home/person/.workbench/logins',
                runner.runtimeContract()
            );
            expect(mount.environment()).toEqual(
                variable
                    ? {
                          [variable]: '/workbench-credentials',
                          ...(runner.name === 'claude-code'
                              ? {
                                    CLAUDE_SECURESTORAGE_CONFIG_DIR:
                                        '/workbench-credentials/claude',
                                }
                              : {}),
                          ...(runner.name === 'opencode'
                              ? {
                                    OPENCODE_DB:
                                        '/workbench-credentials/opencode/opencode.db',
                                }
                              : {}),
                      }
                    : {}
            );
        });

        test(`never binds a native credential store for ${runner.name} in a sandbox`, () => {
            const workbench = fixture(runner.name);
            const request = {
                workbench,
                workspaceDirectory: '/repo',
                environment: {},
                runner: runner.runtimeContract(),
                assets: [],
            };
            const unbound = new PathPlan(
                request,
                new TransferRules('E2B')
            ).environment();
            for (const name of variables) {
                expect(unbound).not.toHaveProperty(name);
            }
        });
    }
});

function fixture(runner: string): ResolvedWorkbench {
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
            runner,
            model: { id: 'openai/gpt-5.6-terra' },
            instructions: './instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            runtime: 'e2b',
            image: 'ghcr.io/example/lux:0.1.0',
        },
    };
}
