import { YAML } from 'bun';
import { WorkbenchPackage } from '../../src/catalog/package.js';
import type { EvalDefinition } from '../../src/evals/core/contracts.js';
import { type EvalPackage, EvalPackages } from '../../src/evals/core/packages.js';
import type { EvalInspection, EvalPlanningHost } from '../../src/evals/core/planner.js';
import type { EvalRegistry, EvalRelease } from '../../src/evals/core/resolution.js';
import { WorkbenchManifestParser } from '../../src/workbench/manifest.js';

export const encode = (text: string) => new TextEncoder().encode(text);

export function packageSource(runner = 'pi'): EvalPackage {
    const manifest = new WorkbenchManifestParser().parse({
        spec: 1,
        name: 'example',
        version: '1.0.0',
        runner,
        model: { id: 'openai/gpt-5.6-terra' },
        instructions: 'instructions.md',
        skills: ['skills/review'],
        tools: ['bun'],
        env: { EXAMPLE_SETTING: { required: true } },
        mcps: [
            { name: 'example', transport: 'http', url: 'https://example.invalid/mcp' },
        ],
        requirements: { memory_gb: 4 },
        runtimes: { local: {}, docker: { image: 'example/app:1.0.0' } },
    });
    return {
        manifest,
        files: new Map([
            ['workbench.yml', encode(YAML.stringify(manifest))],
            ['instructions.md', encode('Expert instructions')],
            [
                'skills/review/SKILL.md',
                encode('---\nname: review\ndescription: Review\n---\nReview'),
            ],
            ['asset.txt', encode('asset')],
            ['evals/shared/.hidden', encode('hidden')],
            ['evals/cases/example/case.yml', encode('hidden')],
            ['evals/variants/instructions.md', encode('Alternative instructions')],
            ['evals/variants/native/models.json', encode('{}')],
            ['evals/candidates/other/workbench.yml', encode(YAML.stringify(manifest))],
            [
                'evals/candidates/other/instructions.md',
                encode('Candidate instructions'),
            ],
            [
                'evals/candidates/other/skills/review/SKILL.md',
                encode('---\nname: review\ndescription: Review\n---\nReview'),
            ],
            ['evals/candidates/other/evals/shared/.hidden', encode('hidden')],
        ]),
        executable: new Set(['asset.txt']),
    };
}

export function packages(source = packageSource()): EvalPackages {
    return new EvalPackages(source, YAML.stringify, YAML.parse);
}

export function definition(): EvalDefinition {
    return {
        spec: 2,
        directory: 'evals',
        trials: 3,
        parallel: 1,
        cases: [
            {
                name: 'example',
                directory: 'evals/cases/example',
                prompt: 'Task',
                checks: [{ run: 'bun test', optional: false }],
                timeoutMinutes: 30,
            },
        ],
    };
}

export async function digest(source: EvalPackage): Promise<string> {
    return WorkbenchPackage.digest(
        [...source.files].map(([path, bytes]) => ({
            path,
            bytes,
            executable: source.executable.has(path),
        }))
    );
}

export class FakeRegistry implements EvalRegistry {
    readonly releases = new Map<string, EvalRelease>();
    readonly requests: string[] = [];
    older: EvalRelease | undefined;

    add(version = '1.0.0', content = packageSource()): EvalRelease {
        const release = { reference: 'example/app', version, package: content };
        this.releases.set(`example/app@${version}`, release);
        this.releases.set('example/app', release);
        return release;
    }

    async release(reference: string): Promise<EvalRelease | undefined> {
        this.requests.push(reference);
        return this.releases.get(reference);
    }

    async previous(
        reference: string,
        version: string
    ): Promise<EvalRelease | undefined> {
        this.requests.push(`previous:${reference}@${version}`);
        return this.older;
    }
}

export class FakePlanningHost implements EvalPlanningHost {
    readonly inspected: EvalPackage[] = [];
    readonly broken = new Set<string>();
    readonly judges: string[] = [];

    async plain(): Promise<EvalPackage> {
        return packages().self;
    }

    async inspect(source: EvalPackage): Promise<EvalInspection> {
        this.inspected.push(source);
        if (this.broken.has(source.manifest.name))
            throw new Error('Install the required runner');
        return {
            route: {
                provider: 'openai',
                nativeProvider: 'openai',
                nativeModel: 'gpt-5.6-terra',
            },
        };
    }

    async judge(model: string): Promise<EvalInspection> {
        this.judges.push(model);
        return this.inspect(packages().self);
    }

    digest(source: EvalPackage): Promise<string> {
        return digest(source);
    }
}
