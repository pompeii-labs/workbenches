import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { YAML } from 'bun';
import { SavedWorkbenchCatalog } from '../catalog/saved.js';
import { RunnerRegistry } from '../runners/registry.js';
import { WorkbenchManifestParser } from '../workbench/manifest.js';
import { declaredRuntimeNames, selectedRuntime } from '../workbench/runtimes.js';
import { WorkbenchSource } from '../workbench/source.js';
import { Workbench } from '../workbench/workbench.js';
import { WorkbenchError } from './core/error.js';
import { evalRuntime } from './runtime.js';

/** Owns creation of an eval set in writable source packages. */
export class EvalInit {
    constructor(
        private readonly home: string,
        private readonly cwd = process.cwd()
    ) {}

    async create(reference = '.'): Promise<string[]> {
        const source = new WorkbenchSource(this.cwd);
        const parsed = source.parse(reference);
        if (
            !reference.includes('/') &&
            (await new SavedWorkbenchCatalog(this.home).find(reference))
        )
            throw this.localRequired();
        const local = await source.local(parsed.source);
        if (!local) throw this.localRequired();
        let directories: string[];
        if (
            await lstat(join(local.directory, 'workbench.yml')).catch(() => undefined)
        ) {
            directories = [local.directory];
        } else {
            const root = join(local.directory, '.workbenches');
            const entries = await readdir(root, { withFileTypes: true }).catch(
                () => []
            );
            directories = entries
                .filter((entry) => entry.isDirectory())
                .map((entry) => join(root, entry.name))
                .sort();
        }
        if (parsed.selector) {
            let candidate = directories.find(
                (directory) => basename(directory) === parsed.selector
            );
            if (!candidate) {
                // Select by manifest name before loading evals, so existing invalid evals still refuse with EVAL_INIT_EXISTS.
                for (const directory of directories) {
                    const manifest = new WorkbenchManifestParser().parse(
                        YAML.parse(
                            await readFile(join(directory, 'workbench.yml'), 'utf8')
                        )
                    );
                    if (manifest.name === parsed.selector) {
                        candidate = directory;
                        break;
                    }
                }
            }
            if (!candidate)
                throw new WorkbenchError(
                    'EVAL_INIT_NOT_FOUND',
                    `Workbench not found: ${parsed.selector}`
                );
            directories = [candidate];
        }
        if (!directories.length)
            throw new WorkbenchError(
                'EVAL_INIT_NOT_FOUND',
                'No matching Workbenches found'
            );
        for (const directory of directories) await this.assertAbsent(directory);
        const packages = await Promise.all(
            directories.map((directory) =>
                Workbench.load(directory, RunnerRegistry.standard())
            )
        );
        const templates = packages.map((workbench) => {
            const runtime = selectedRuntime(evalRuntime(workbench)).name;
            const model = YAML.stringify(workbench.manifest.model.id).trim();
            const docker = declaredRuntimeNames(workbench.manifest).includes('docker');
            return [
                'spec: 1',
                '# Trial settings, overridden by --trials, --parallel, --split, --max-cost, and --runtime.',
                'run:',
                '  trials: 3',
                '  parallel: 1',
                '  split: all',
                '  # max_cost: 5',
                `  # runtime: ${runtime}`,
                '# Plain comparison models, overridden by --vs or disabled by --no-compare.',
                'compare:',
                '  models:',
                `    - ${model}`,
                ...(docker
                    ? [
                          `  # image: images.workbenches.dev/base/${workbench.manifest.runner}:1.0.0 # Docker only; no CLI override.`,
                      ]
                    : []),
                '# Rubric judge model; no CLI override (unused without judge.md).',
                '# judge:',
                `#   model: ${model}`,
                '',
            ].join('\n');
        });
        const created: string[] = [];
        for (const [index, directory] of directories.entries()) {
            const yaml = templates[index];
            if (yaml === undefined) throw new Error('Missing eval template');
            const root = join(directory, 'evals');
            try {
                await mkdir(root);
            } catch (error) {
                await this.assertAbsent(directory);
                throw error;
            }
            const files = {
                'eval.yml': yaml,
                'train/example/prompt.md':
                    'Create hello.txt containing exactly hello followed by a newline.\n',
                'train/example/check':
                    '#!/bin/sh\nset -eu\nprintf "hello\\n" | cmp -s - hello.txt\n',
                'train/example/reference/hello.txt': 'hello\n',
            };
            await mkdir(join(root, 'train/example/reference'), { recursive: true });
            for (const [path, content] of Object.entries(files)) {
                const target = join(root, path);
                await writeFile(target, content, {
                    flag: 'wx',
                    mode: path.endsWith('/check') ? 0o755 : 0o644,
                });
                created.push(target);
            }
        }
        return created;
    }

    private async assertAbsent(directory: string): Promise<void> {
        if (await lstat(join(directory, 'evals')).catch(() => undefined))
            throw new WorkbenchError(
                'EVAL_INIT_EXISTS',
                `evals/ already exists in ${directory}; nothing written`
            );
    }

    private localRequired(): WorkbenchError {
        return new WorkbenchError(
            'EVAL_INIT_LOCAL_REQUIRED',
            'eval init requires a local source package (a directory or .#name), not a saved alias or remote source'
        );
    }
}
