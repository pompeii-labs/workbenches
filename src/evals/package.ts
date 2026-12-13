import { cp, lstat, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { YAML } from 'bun';
import { WorkbenchPackage } from '../catalog/package.js';
import type { ModelCatalogSnapshot } from '../models/snapshot.js';
import { RunnerRegistry } from '../runners/registry.js';
import { WorkspaceProtection } from '../runtimes/staging/protection.js';
import type { ResolvedWorkbench } from '../types.js';
import { PackagePartition } from '../workbench/packagepartition.js';
import { declaredRuntimes, selectedRuntime } from '../workbench/runtimes.js';
import type { EvalArm, EvalCase } from './core/contracts.js';
import { WorkbenchError } from './core/error.js';
import { prepareJudge, preparePlain } from './core/package.js';
import { EvalPlainImage } from './core/plainimage.js';
import { EvalFolder } from './folder.js';
import { EvalFormat } from './format.js';

/** Freezes one package before a comparison; both arms derive from those bytes. */
export class EvalPackage {
    private root: string | undefined;
    private arms: Record<EvalArm, ResolvedWorkbench> | undefined;
    private contentDigest: string | undefined;
    private evalDigest: string | undefined;
    private image: string | undefined;
    private plainImages: EvalPlainImage | undefined;
    private readonly plainPins = new Map<string, string>();
    private readonly plainModels = new Map<string, ResolvedWorkbench>();

    private plainPermissions = false;
    private judgeView: ResolvedWorkbench | undefined;

    constructor(
        private readonly workbench: ResolvedWorkbench,
        private readonly runners: Pick<
            RunnerRegistry,
            'resolve'
        > = RunnerRegistry.standard()
    ) {}

    async freeze(): Promise<void> {
        this.root = await mkdtemp(join(tmpdir(), 'workbench-eval-package-'));
        await this.validate(this.workbench.packageDirectory);
        const destination = join(this.root, 'workbench');
        await cp(this.workbench.packageDirectory, destination, { recursive: true });
        const partition = new PackagePartition(
            await new WorkbenchPackage(this.remap(destination)).files()
        );
        this.contentDigest = WorkbenchPackage.digest(partition.content);
        this.evalDigest = WorkbenchPackage.digest(partition.evals);
        const plainDirectory = join(this.root, 'plain');
        await mkdir(plainDirectory);
        const workbench = this.remap(destination);
        this.plainImages = new EvalPlainImage(
            workbench,
            await new EvalFormat().load(destination)
        );
        const plain = this.remap(plainDirectory);
        const { runner_config: _rules, ...manifest } = plain.manifest;
        const { runnerConfigPath: _config, ...resolved } = plain;
        const instructionsPath = join(plainDirectory, 'instructions.md');
        await writeFile(instructionsPath, '');
        const plainManifest = this.plainImages.apply({
            ...plain,
            manifest: {
                ...manifest,
                instructions: 'instructions.md',
                skills: [],
                tools: [],
                mcps: [],
            },
        }).manifest;
        await writeFile(plain.manifestPath, YAML.stringify(plainManifest));
        this.arms = {
            workbench,
            plain: {
                ...resolved,
                instructionsPath,
                skills: [],
                manifest: plainManifest,
            },
        };
    }

    arm(arm: EvalArm, entry?: EvalCase, model?: string): ResolvedWorkbench {
        if (!this.arms)
            throw new WorkbenchError(
                'EVAL_PACKAGE_NOT_READY',
                'Freeze the eval package first'
            );
        const workbench =
            (arm === 'plain'
                ? this.plainModels.get(model ?? this.workbench.manifest.model.id)
                : undefined) ?? this.arms[arm];
        if (arm === 'plain' && this.plainImages) {
            const reference = this.plainImages.reference(entry);
            return this.plainImages.apply(
                workbench,
                entry,
                reference ? this.plainPins.get(reference) : undefined
            );
        }
        // Provider template IDs pin prepared runtimes, not OCI image declarations.
        if (!this.image?.match(/(?:^|@)sha256:[a-f0-9]{64}$/)) return workbench;
        const { name, ...runtime } = selectedRuntime(workbench);
        return {
            ...workbench,
            manifest: {
                ...workbench.manifest,
                runtimes: {
                    ...declaredRuntimes(workbench.manifest),
                    [name]: { ...runtime, image: this.image },
                },
                ...(workbench.manifest.runtime ? { image: this.image } : {}),
            },
        };
    }

    plainReference(entry?: EvalCase): string | undefined {
        return this.plainImages?.reference(entry);
    }

    pinPlainImage(reference: string, image: string): void {
        const pinned = this.plainPins.get(reference);
        if (pinned && pinned !== image)
            throw new WorkbenchError(
                'EVAL_PIN_CHANGED',
                'Plain runtime image changed during evaluation'
            );
        this.plainPins.set(reference, image);
    }

    async preparePlain(
        catalog: ModelCatalogSnapshot,
        route: { provider: string; model: string; connection: string },
        model = this.workbench.manifest.model.id
    ): Promise<'stripped' | 'model-connection-only'> {
        const source = this.judgeSource(model);
        const base = this.arms?.plain ?? this.arm('plain');
        const directory = join(base.packageDirectory, `model-${this.plainModels.size}`);
        await mkdir(directory, { recursive: true });
        const { runnerConfigPath: _path, ...resolved } = base;
        const { runner_config: _config, ...manifest } = base.manifest;
        const plain = {
            ...resolved,
            packageDirectory: directory,
            repositoryDirectory: directory,
            manifestPath: join(directory, 'workbench.yml'),
            instructionsPath: join(directory, 'instructions.md'),
            manifest: { ...manifest, model: source.manifest.model },
        };
        await writeFile(plain.instructionsPath, '');
        await writeFile(plain.manifestPath, YAML.stringify(plain.manifest));
        const isolated = await this.connection(source, plain, catalog, route, 'plain');
        if (!this.arms)
            throw new WorkbenchError(
                'EVAL_PACKAGE_NOT_READY',
                'Freeze the package first'
            );
        this.plainModels.set(model, isolated.view);
        this.plainPermissions = isolated.permissions;
        return isolated.connection ? 'model-connection-only' : 'stripped';
    }

    get plainPermissionRules(): boolean {
        return this.plainPermissions;
    }

    judgeSource(model: string): ResolvedWorkbench {
        const source = this.arm('workbench');
        return {
            ...source,
            manifest: {
                ...source.manifest,
                model:
                    model === source.manifest.model.id
                        ? source.manifest.model
                        : { id: model },
            },
        };
    }

    async prepareJudge(
        catalog: ModelCatalogSnapshot,
        model: string,
        route: { provider: string; model: string; connection: string }
    ): Promise<void> {
        if (!this.root)
            throw new WorkbenchError(
                'EVAL_PACKAGE_NOT_READY',
                'Freeze the package first'
            );
        const source = this.judgeSource(model);
        const plain = this.judgingView(this.arm('plain'));
        const { runnerConfigPath: _path, ...resolved } = plain;
        const { runner_config: _config, ...base } = plain.manifest;
        const directory = join(this.root, 'judge');
        await mkdir(directory, { recursive: true });
        const manifest = {
            ...base,
            instructions: 'instructions.md',
            model: source.manifest.model,
        };
        const target = {
            ...resolved,
            packageDirectory: directory,
            repositoryDirectory: directory,
            manifestPath: join(directory, 'workbench.yml'),
            instructionsPath: join(directory, 'instructions.md'),
            manifest,
        };
        await writeFile(target.instructionsPath, '');
        await writeFile(target.manifestPath, YAML.stringify(manifest));
        this.judgeView = (
            await this.connection(source, target, catalog, route, 'judge')
        ).view;
    }

    private async connection(
        source: ResolvedWorkbench,
        target: ResolvedWorkbench,
        catalog: ModelCatalogSnapshot,
        route: { provider: string; model: string; connection: string },
        role: 'plain' | 'judge'
    ): Promise<{ view: ResolvedWorkbench; connection: boolean; permissions: boolean }> {
        const runner = this.runners.resolve(source.manifest.runner);
        const configuration = runner.evalConfiguration?.forFiles?.bind(
            runner.evalConfiguration
        );
        const derive = role === 'plain' ? preparePlain : prepareJudge;
        const plainImage = selectedRuntime(target).image;
        const isolated = await derive(
            {
                manifest: {
                    ...target.manifest,
                    ...(source.manifest.runner_config
                        ? { runner_config: source.manifest.runner_config }
                        : {}),
                },
                files: new Map(
                    (await new WorkbenchPackage(source).files()).map((file) => [
                        file.path,
                        file.bytes,
                    ])
                ),
            },
            {
                model: target.manifest.model.id,
                route,
                catalog,
                runtime: selectedRuntime(source).name,
                ...(typeof plainImage === 'string' ? { plainImage } : {}),
                ...(configuration ? { configuration } : {}),
                packagedProviders: runner.connection.packagedProviders,
            }
        );
        const manifest = isolated.manifest;
        for (const [name, bytes] of isolated.files) {
            const path = join(target.packageDirectory, name);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, bytes);
        }
        await writeFile(target.manifestPath, YAML.stringify(manifest));
        const path = manifest.runner_config
            ? join(target.packageDirectory, manifest.runner_config)
            : undefined;
        return {
            view: { ...target, ...(path ? { runnerConfigPath: path } : {}), manifest },
            connection: isolated.connection,
            permissions: isolated.permissions,
        };
    }

    judge(model: string): ResolvedWorkbench {
        if (this.judgeView?.manifest.model.id === model)
            return this.judgingView(this.judgeView);
        const plain = this.judgingView(this.arm('plain'));
        if (model === this.workbench.manifest.model.id) return plain;
        const { runnerConfigPath: _path, ...resolved } = plain;
        const { runner_config: _config, ...manifest } = plain.manifest;
        return { ...resolved, manifest: { ...manifest, model: { id: model } } };
    }

    private judgingView(view: ResolvedWorkbench): ResolvedWorkbench {
        const source = this.arm('workbench');
        const {
            image: _image,
            docker: _docker,
            runtimes: _runtimes,
            ...manifest
        } = view.manifest;
        return {
            ...view,
            manifest: {
                ...manifest,
                runtimes: declaredRuntimes(source.manifest),
                ...(source.manifest.runtime
                    ? { image: source.manifest.image, docker: source.manifest.docker }
                    : {}),
            },
        };
    }

    pinImage(image?: string): void {
        if (this.image && image !== this.image)
            throw new WorkbenchError(
                'EVAL_PIN_CHANGED',
                'Runtime image changed during evaluation'
            );
        this.image = image;
    }

    get digest(): string {
        if (!this.contentDigest)
            throw new WorkbenchError(
                'EVAL_PACKAGE_NOT_READY',
                'Freeze the eval package first'
            );
        return this.contentDigest;
    }

    get evalsDigest(): string {
        if (!this.evalDigest)
            throw new WorkbenchError(
                'EVAL_PACKAGE_NOT_READY',
                'Freeze the eval package first'
            );
        return this.evalDigest;
    }

    async cleanup(): Promise<void> {
        await new EvalFolder(this.root).remove();
    }

    private remap(destination: string): ResolvedWorkbench {
        const path = (source: string) => {
            const suffix = relative(this.workbench.packageDirectory, source);
            if (suffix === '..' || suffix.startsWith('../'))
                throw new WorkbenchError(
                    'EVAL_PACKAGE_EXTERNAL_PATH',
                    'Eval packages must contain their instructions, skills, and runner configuration'
                );
            return join(destination, suffix);
        };
        return {
            ...this.workbench,
            repositoryDirectory: destination,
            packageDirectory: destination,
            manifestPath: path(this.workbench.manifestPath),
            instructionsPath: path(this.workbench.instructionsPath),
            ...(this.workbench.runnerConfigPath
                ? { runnerConfigPath: path(this.workbench.runnerConfigPath) }
                : {}),
            skills: this.workbench.skills.map((skill) => ({
                ...skill,
                directory: path(skill.directory),
                manifestPath: path(skill.manifestPath),
            })),
        };
    }

    private async validate(directory: string): Promise<void> {
        for (const name of await readdir(directory)) {
            const path = join(directory, name);
            const details = await lstat(path);
            if (
                details.isSymbolicLink() ||
                (!details.isDirectory() && !details.isFile())
            )
                throw new WorkbenchError(
                    'EVAL_PACKAGE_UNSAFE',
                    'Eval packages must contain regular files and directories'
                );
            const parts = relative(this.workbench.packageDirectory, path).split('/');
            if (
                !PackagePartition.isEval(parts.join('/')) &&
                new WorkspaceProtection().protectedWorkspacePath(parts.join('/'))
            )
                throw new WorkbenchError(
                    'EVAL_PACKAGE_UNSAFE',
                    'Protected files cannot enter an eval snapshot'
                );
            if (details.isDirectory()) await this.validate(path);
        }
    }
}
