import { afterEach } from 'bun:test';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { seedModelCatalogFixture } from '../../test/model-catalog-fixture.js';
import { SavedWorkbenchCatalog } from '../catalog/saved.js';
import { RunnerRegistry } from '../runners/registry.js';
import { quote } from '../runtimes/staging/shell.js';
import { Workbench } from '../workbench/workbench.js';

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(
        roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
    );
});

export class CliFixture {
    private constructor(
        readonly root: string,
        readonly home: string,
        readonly packageDirectory: string,
        readonly runner: string
    ) {}

    static async create(): Promise<CliFixture> {
        const root = await mkdtemp(join(tmpdir(), 'workbench-eval-cli-'));
        roots.push(root);
        const home = join(root, 'home');
        const packageDirectory = join(root, '.workbenches', 'example');
        await mkdir(dirname(packageDirectory), { recursive: true });
        await cp(
            resolve('test/fixtures/evals/.workbenches/example'),
            packageDirectory,
            {
                recursive: true,
            }
        );
        await seedModelCatalogFixture(home);
        const workbench = await Workbench.load(
            packageDirectory,
            RunnerRegistry.standard()
        );
        await new SavedWorkbenchCatalog(home).addLocal({ alias: 'example', workbench });
        return new CliFixture(root, home, packageDirectory, workbench.manifest.runner);
    }

    run(
        args: string[],
        entry = 'src/cli.ts',
        inheritedProvider = true,
        cwd = resolve('.'),
        environment: Record<string, string> = {}
    ): Promise<{ code: number; stdout: string; stderr: string }> {
        return new Promise((done) => {
            execFile(
                process.execPath,
                [resolve(entry), ...args],
                {
                    cwd,
                    timeout: 20000,
                    env: {
                        HOME: this.root,
                        WORKBENCH_HOME: this.home,
                        PATH: `${join(this.root, 'bin')}:${resolve('test/fixtures/evals/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
                        ...(inheritedProvider
                            ? { OPENAI_API_KEY: 'fixture-placeholder-not-a-key' }
                            : {}),
                        NO_COLOR: '1',
                        GIT_AUTHOR_NAME: 'Eval fixture',
                        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                        GIT_COMMITTER_NAME: 'Eval fixture',
                        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
                        ...environment,
                    },
                },
                (error, stdout, stderr) =>
                    done({
                        code:
                            error && 'code' in error && typeof error.code === 'number'
                                ? error.code
                                : error
                                  ? 1
                                  : 0,
                        stdout,
                        stderr,
                    })
            );
        });
    }

    async watchTrials(): Promise<string> {
        const bin = join(this.root, 'bin');
        await mkdir(bin, { recursive: true });
        const marker = join(this.root, 'model-started');
        await writeFile(
            join(bin, this.runner),
            `#!/bin/sh\ncase " $* " in *" rpc "*) printf 'started\\n' >> ${quote(marker)} ;; esac\nexec ${quote(resolve('test/fixtures/evals/bin/pi'))} "$@"\n`,
            { mode: 0o700 }
        );
        return marker;
    }

    async runtimes(declaration: string): Promise<void> {
        const path = join(this.packageDirectory, 'workbench.yml');
        await writeFile(
            path,
            (await readFile(path, 'utf8')).replace('  local: {}', declaration)
        );
    }

    async unknownModel(unsupported = false): Promise<void> {
        const native = join(this.packageDirectory, 'native');
        await mkdir(native, { recursive: true });
        await writeFile(
            join(native, 'models.json'),
            JSON.stringify({
                providers: {
                    openai: {
                        baseUrl: 'https://example.invalid',
                        apiKey: 'OPENAI_API_KEY',
                        models: [
                            {
                                id: 'custom-native',
                                name: 'Custom',
                                contextWindow: 10000,
                                maxTokens: 1000,
                            },
                        ],
                        ...(unsupported
                            ? { dynamic_hook: 'inseparable transport plugin' }
                            : {}),
                    },
                },
            })
        );
        await writeFile(
            join(native, 'APPEND_SYSTEM.md'),
            'Expert fixture instructions'
        );
        await writeFile(
            join(this.packageDirectory, 'workbench.yml'),
            `spec: 1\nname: eval-example\nversion: 1.0.0\nrunner: ${this.runner}\nmodel:\n  id: custom/example\n  routes:\n    - provider: openai\n      model: custom-native\ninstructions: instructions.md\nrunner_config: native\nruntimes:\n  local: {}\n`
        );
    }
}
