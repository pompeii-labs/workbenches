import { basename, join } from '../../../runners/files/paths.js';
import type { WorkbenchManifest } from '../../../types.js';
import { WorkbenchManifestParser } from '../../../workbench/manifest.js';
import { PackagePartition } from '../../../workbench/packagepartition.js';
import { WorkbenchError } from '../error.js';
import type { EvalPackageSource } from '../package.js';
import type { EvalV2Workbench } from './contracts.js';

export interface EvalV2Package extends EvalPackageSource {
    executable: ReadonlySet<string>;
    directories?: ReadonlySet<string>;
}

/** Owns frozen source bytes and applies only explicitly named swaps. */
export class EvalV2Packages {
    readonly self: EvalV2Package;
    private readonly source: EvalV2Package;
    private readonly parser: WorkbenchManifestParser;

    constructor(
        source: EvalPackageSource & {
            executable?: ReadonlySet<string>;
            directories?: ReadonlySet<string>;
        },
        private readonly stringify: (value: unknown) => string,
        private readonly yaml: (text: string) => unknown
    ) {
        this.parser = new WorkbenchManifestParser(yaml);
        this.source = {
            manifest: structuredClone(source.manifest),
            files: new Map(
                [...source.files].map(([path, bytes]) => [path, bytes.slice()])
            ),
            executable: new Set(source.executable),
            directories: new Set(source.directories),
        };
        this.self = this.clean(this.source);
    }

    clean(
        source: EvalPackageSource & {
            executable?: ReadonlySet<string>;
            directories?: ReadonlySet<string>;
        }
    ): EvalV2Package {
        const content = (path: string) => !PackagePartition.isEval(path);
        return {
            manifest: structuredClone(source.manifest),
            files: new Map(
                [...source.files]
                    .filter(([path]) => content(path))
                    .map(([path, bytes]) => [path, bytes.slice()])
            ),
            executable: new Set([...(source.executable ?? [])].filter(content)),
            directories: new Set([...(source.directories ?? [])].filter(content)),
        };
    }

    candidate(reference: string): EvalV2Package {
        const prefix = `evals/${reference.replace(/^\.\//, '')}/`;
        const files = new Map(
            [...this.source.files]
                .filter(([path]) => path.startsWith(prefix))
                .map(([path, bytes]) => [path.slice(prefix.length), bytes])
        );
        const bytes = files.get('workbench.yml');
        if (!bytes)
            throw new WorkbenchError(
                'EVAL_SETUP_INVALID',
                `Candidate ${reference} has no workbench.yml`
            );
        return this.clean({
            manifest: this.parser.parse(this.yaml(new TextDecoder().decode(bytes))),
            files,
            executable: new Set(
                [...this.source.executable]
                    .filter((path) => path.startsWith(prefix))
                    .map((path) => path.slice(prefix.length))
            ),
            directories: new Set(
                [...(this.source.directories ?? [])]
                    .filter((path) => path.startsWith(prefix))
                    .map((path) => path.slice(prefix.length))
            ),
        });
    }

    swap(
        source: EvalV2Package,
        swaps: Omit<EvalV2Workbench, 'workbench'>
    ): EvalV2Package {
        const files = new Map(source.files);
        const executable = new Set(source.executable);
        const directories = new Set(source.directories);
        const promoted = new Set<string>();
        const copy = (path: string): string => {
            if (
                [...this.source.files.keys()].some(
                    (name) =>
                        name.startsWith(`evals/${path}/`) &&
                        /^evals\/candidates\/[^/]+\/evals\//.test(name)
                )
            )
                throw new WorkbenchError(
                    'EVAL_SETUP_INVALID',
                    `Swap path contains a candidate's evals: ${path}`
                );
            const target = `setup/${path}`;
            let found = false;
            for (const directory of this.source.directories ?? []) {
                if (
                    directory === `evals/${path}` ||
                    directory.startsWith(`evals/${path}/`)
                ) {
                    directories.add(`setup/${directory.slice('evals/'.length)}`);
                    found = true;
                }
            }
            for (const [name, bytes] of this.source.files) {
                if (name !== `evals/${path}` && !name.startsWith(`evals/${path}/`))
                    continue;
                const destination = `setup/${name.slice('evals/'.length)}`;
                if (files.has(destination) && !promoted.has(destination))
                    throw new WorkbenchError(
                        'EVAL_SETUP_INVALID',
                        `Swap path collides with package content: ${destination}`
                    );
                files.set(destination, bytes.slice());
                promoted.add(destination);
                if (this.source.executable.has(name)) executable.add(destination);
                found = true;
            }
            if (!found)
                throw new WorkbenchError(
                    'EVAL_SETUP_INVALID',
                    `Swap path does not exist: ${path}`
                );
            return target;
        };
        let manifest: WorkbenchManifest = structuredClone(source.manifest);
        if (swaps.model) manifest.model = { ...manifest.model, id: swaps.model };
        if (swaps.instructions) manifest.instructions = copy(swaps.instructions);
        if (swaps.runner_config) manifest.runner_config = copy(swaps.runner_config);
        if (swaps.skills) {
            const available = new Map(
                source.manifest.skills.map((path) => [this.skill(files, path), path])
            );
            const names = new Set<string>();
            manifest.skills = swaps.skills.map((value) => {
                const path = value.includes('/') ? copy(value) : available.get(value);
                if (!path)
                    throw new WorkbenchError(
                        'EVAL_SETUP_INVALID',
                        `Skill ${value} is not declared by the source package; use a folder path`
                    );
                const name = this.skill(files, path);
                if (names.has(name))
                    throw new WorkbenchError(
                        'EVAL_SETUP_INVALID',
                        `Duplicate skill name: ${name}`
                    );
                names.add(name);
                return path;
            });
        }
        manifest = this.parser.parse(manifest);
        if (Object.keys(swaps).length)
            files.set(
                'workbench.yml',
                new TextEncoder().encode(this.stringify(manifest))
            );
        return { manifest, files, executable, directories };
    }

    private skill(files: ReadonlyMap<string, Uint8Array>, path: string): string {
        const bytes = files.get(join(path, 'SKILL.md'));
        if (!bytes)
            throw new WorkbenchError(
                'EVAL_SETUP_INVALID',
                `Skill manifest does not exist: ${path}/SKILL.md`
            );
        return this.parser.parseSkill(
            new TextDecoder().decode(bytes),
            basename(path),
            path
        ).name;
    }
}
