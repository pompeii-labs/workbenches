import { YAML } from 'bun';
import { RunnerRegistry } from '../runners/registry.js';
import type { EvalFiles } from './core/files.js';
import { EvalReader } from './core/reader.js';
import { EvalV2Format } from './core/v2/format.js';

export const manifest =
    'spec: 1\nname: example\nversion: 1.0.0\nrunner: pi\nmodel: { id: openai/example }\ninstructions: instructions.md\nskills: []\nruntimes:\n  local: {}\n';
export const basicCase = { prompt: 'Do something', checks: [{ run: 'bun test' }] };
export const repository = { repository: 'example/app', commit: '21832921' };
export const judge = { model: 'openai/example' };

export class PackageFiles implements EvalFiles {
    readonly links = new Set<string>();
    constructor(readonly entries: Record<string, string>) {}
    async stat(path: string) {
        if (this.links.has(path)) return { kind: 'symlink' as const, mode: 0o777 };
        if (path in this.entries) return { kind: 'file' as const, mode: 0o644 };
        if (Object.keys(this.entries).some((key) => key.startsWith(`${path}/`)))
            return { kind: 'directory' as const, mode: 0o755 };
        return undefined;
    }
    async list(path: string) {
        return [
            ...new Set(
                Object.keys(this.entries)
                    .filter((key) => key.startsWith(`${path}/`))
                    .map((key) => key.slice(path.length + 1).split('/')[0] ?? '')
            ),
        ];
    }
    async read(path: string) {
        return new TextEncoder().encode(this.entries[path] ?? '');
    }
}

export function packageFiles(
    config: unknown = { spec: 2 },
    entry: unknown = basicCase
) {
    return new PackageFiles({
        'package/workbench.yml': manifest,
        'package/evals/eval.yml': YAML.stringify(config),
        'package/evals/cases/example/case.yml': YAML.stringify(entry),
        'package/evals/cases/example/first.patch': 'patch',
        'package/evals/fixtures/empty/.keep': '',
        'package/evals/variants/instructions.md': 'Instructions',
        'package/evals/variants/native/config.json': '{}',
        'package/evals/variants/skill/SKILL.md':
            '---\nname: extra\ndescription: Example\n---\nExample',
        ...Object.fromEntries(
            ['one', 'two', 'three'].flatMap((name) => [
                [`package/evals/candidates/${name}/workbench.yml`, manifest],
                [`package/evals/candidates/${name}/instructions.md`, 'Instructions'],
            ])
        ),
    });
}

const runners = RunnerRegistry.standard();
export const firstRunner = runners.list()[1]?.name ?? '';
export const secondRunner = runners.list()[0]?.name ?? '';
export const thirdRunner = runners.list()[2]?.name ?? '';
export function load(files: PackageFiles, parse = YAML.parse) {
    return new EvalV2Format(files, parse, runners).load('package');
}
export function read(files: PackageFiles) {
    return new EvalReader(files, YAML.parse, runners).load('package');
}
