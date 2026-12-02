import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliFixture } from '../../src/evals/cli.fixture.js';
import { EvalHost } from '../../src/evals/host.js';
import { EvalPackage } from '../../src/evals/package.js';
import { EvalRender } from '../../src/evals/render.js';
import { RunnerRegistry } from '../../src/runners/registry.js';
import { LocalRuntimeProvider } from '../../src/runtimes/local.js';
import { NodeHost } from '../../src/workbench/host.js';
import { Workbench } from '../../src/workbench/workbench.js';

const notice =
    'Local OpenCode 1 loads your global OpenCode config into both arms and the judge. Use --runtime docker for a clean comparison.';

for (const version of ['1.18.26', '1.19.0', '2.2.2']) {
    for (const state of ['absent', 'empty', 'populated']) {
        test(`eval ${version} with ${state} global config records and renders provenance`, async () => {
            const fixture = await CliFixture.create();
            const manifest = join(fixture.packageDirectory, 'workbench.yml');
            await writeFile(
                manifest,
                (await readFile(manifest, 'utf8')).replace(
                    'runner: pi',
                    'runner: opencode'
                )
            );
            await mkdir(join(fixture.root, 'bin'), { recursive: true });
            await writeFile(
                join(fixture.root, 'bin/opencode'),
                `#!/bin/sh\ncase "$1" in --version) printf '${version}\\n';; auth) printf '[]\\n';; *) exit 1;; esac\n`,
                { mode: 0o755 }
            );
            if (state !== 'absent')
                await mkdir(join(fixture.root, '.config/opencode'), {
                    recursive: true,
                });
            if (state === 'populated')
                await writeFile(
                    join(fixture.root, '.config/opencode/opencode.json'),
                    '{}'
                );
            const expected = version.startsWith('1.') && state === 'populated';
            const result = await fixture.run([
                'eval',
                'example',
                '--max-cost',
                '0',
                '--yes',
                '--json',
            ]);
            expect(result.code).toBe(0);
            const document = JSON.parse(result.stdout);
            expect(document.pin.local_opencode_global_config).toBe(
                expected ? true : undefined
            );
            expect(result.stderr.split(notice).length - 1).toBe(expected ? 1 : 0);
            const human = await fixture.run([
                'eval',
                'example',
                '--max-cost',
                '0',
                '--yes',
            ]);
            expect(human.code).toBe(0);
            expect(human.stdout.split(notice).length - 1).toBe(expected ? 1 : 0);
        });
    }
}

test.each(['local', 'docker'])(
    'calibration on %s records global config only for local OpenCode 1',
    async (runtime) => {
        const fixture = await CliFixture.create();
        const manifest = join(fixture.packageDirectory, 'workbench.yml');
        await writeFile(
            manifest,
            (await readFile(manifest, 'utf8')).replace('runner: pi', 'runner: opencode')
        );
        await mkdir(join(fixture.root, '.config/opencode'), { recursive: true });
        await writeFile(
            join(fixture.root, '.config/opencode/AGENTS.md'),
            'Global instructions'
        );
        await mkdir(join(fixture.root, 'bin'), { recursive: true });
        await writeFile(join(fixture.root, 'bin/opencode'), '#!/bin/sh\nexit 1\n', {
            mode: 0o755,
        });
        const runners = RunnerRegistry.standard();
        const loaded = await Workbench.load(fixture.packageDirectory, runners);
        const workbench = {
            ...loaded,
            manifest: {
                ...loaded.manifest,
                runtimes:
                    runtime === 'local'
                        ? { local: {} }
                        : { docker: { image: 'example.invalid/fixture:1' } },
            },
        };
        const packages = new EvalPackage(workbench, runners);
        await packages.freeze();
        try {
            const host = new EvalHost(packages, {
                home: fixture.home,
                runners,
                environment: {
                    HOME: fixture.root,
                    PATH: `${join(fixture.root, 'bin')}:/usr/bin:/bin`,
                },
                runtimes: {
                    resolve: () => ({
                        name: runtime,
                        placement: runtime === 'local' ? 'host' : 'container',
                        async prepare(request) {
                            const prepared = await new LocalRuntimeProvider({
                                host: new NodeHost(),
                            }).prepare({
                                ...request,
                                workbench: {
                                    ...request.workbench,
                                    manifest: {
                                        ...request.workbench.manifest,
                                        runtimes: { local: {} },
                                    },
                                },
                            });
                            return Object.assign(prepared, {
                                name: runtime,
                                execute: async () => ({
                                    code: 0,
                                    stdout: '1.18.26\n',
                                    stderr: '',
                                }),
                            });
                        },
                    }),
                },
            });
            const pin = await host.inspect('test', true);
            expect(pin.local_opencode_global_config).toBe(
                runtime === 'local' ? true : undefined
            );
            const judged = {
                case: 'write-summary',
                passed: true,
                reference_passed: true,
                fixture_passed: false,
                judge_cost: 0.01,
                judge_tokens: { input: 1, output: 1 },
                reference_judge_score: 0.9,
            };
            expect(
                new EvalRender({ id: 'eval_fixture', pin, calibration: [judged] })
                    .text()
                    .includes(notice)
            ).toBe(runtime === 'local');
            expect(
                new EvalRender({ id: 'eval_fixture', pin, calibration: [] })
                    .text()
                    .includes(notice)
            ).toBe(false);
        } finally {
            await packages.cleanup();
        }
    }
);
