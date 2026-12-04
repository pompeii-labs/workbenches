import { expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EvalPackage } from '../../src/evals/package.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { Workbench } from '../../src/workbench/workbench.js';
import { modelCatalogFixture } from '../model-catalog-fixture.js';

test.each(['opencode', 'claude-code'])(
    'plain %s config retains permissions without labeling them as model connectivity',
    async (runner) => {
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-permissions-'));
        let packages: EvalPackage | undefined;
        try {
            const source = join(root, '.workbenches', 'example');
            await cp(resolve('test/fixtures/evals/.workbenches/example'), source, {
                recursive: true,
            });
            const loaded = await Workbench.load(source, RunnerRegistry.standard());
            const config =
                runner === 'opencode'
                    ? {
                          permission: { edit: 'allow', private_tool: 'ask' },
                          mcp: { private: {} },
                          agent: { expert: {} },
                          instructions: ['expert.md'],
                          plugin: ['expert'],
                      }
                    : {
                          permissions: {
                              allow: ['Write', 'mcp__private__tool'],
                              deny: ['Bash(rm:*)'],
                          },
                          max_turns: 3,
                      };
            const path = join(source, 'runner.json');
            await writeFile(path, JSON.stringify(config));
            packages = new EvalPackage({
                ...loaded,
                runnerConfigPath: path,
                manifest: {
                    ...loaded.manifest,
                    runner,
                    runner_config: 'runner.json',
                    model: {
                        id:
                            runner === 'opencode'
                                ? 'openai/gpt-5.6-terra'
                                : 'anthropic/claude-sonnet-4-5',
                    },
                },
            });
            const route = {
                provider: runner === 'opencode' ? 'openai' : 'anthropic',
                model: 'native',
                connection: runner === 'opencode' ? 'openai' : 'anthropic',
            };
            await packages.freeze();
            for (let index = 0; index < 2; index++) {
                expect(await packages.preparePlain(modelCatalogFixture, route)).toBe(
                    'stripped'
                );
                expect(packages.plainPermissionRules).toBe(true);
                expect(
                    JSON.parse(
                        await readFile(
                            packages.arm('plain').runnerConfigPath ?? '',
                            'utf8'
                        )
                    )
                ).toEqual(
                    runner === 'opencode'
                        ? { permission: config.permission }
                        : { permissions: config.permissions }
                );
            }
            await packages.prepareJudge(
                modelCatalogFixture,
                packages.arm('workbench').manifest.model.id,
                route
            );
            expect(
                packages.judge(packages.arm('workbench').manifest.model.id)
                    .runnerConfigPath
            ).toBeUndefined();
        } finally {
            await packages?.cleanup();
            await rm(root, { recursive: true, force: true });
            expect(
                await Bun.file(join(root, '.workbenches/example/runner.json')).exists()
            ).toBe(false);
        }
    }
);
