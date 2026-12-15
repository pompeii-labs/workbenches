import type { ModelCatalogSnapshot } from '../../models/snapshot.js';
import { MemoryRunnerFiles } from '../../runners/files/memory.js';
import type { Runner } from '../../runners/runner.js';
import type { WorkbenchManifest } from '../../types.js';
import { declaredRuntimes } from '../../workbench/runtimes.js';
import type { EvalSetup } from './contracts.js';
import { WorkbenchError } from './error.js';
import { type EvalPackageSource, prepareJudge, preparePlain } from './package.js';
import type { EvalPackage, EvalPackages } from './packages.js';
import { EvalPlainImage } from './plainimage.js';

/** Builds expertise-free packages using each runner's declared isolation policy. */
export class EvalPlain {
    constructor(
        private readonly packages: EvalPackages,
        private readonly catalog: ModelCatalogSnapshot,
        private readonly stringify: (value: unknown) => string
    ) {}

    source(
        setup: Extract<EvalSetup, { runner: string }>,
        runtime: string,
        judge = false
    ): EvalPackage {
        const self = this.packages.self;
        if (!declaredRuntimes(self.manifest)[runtime])
            throw new WorkbenchError(
                'EVAL_RUNTIME_UNSUPPORTED',
                `Declare runtime ${runtime} in the evaluated package`
            );
        if (
            setup.runner !== self.manifest.runner &&
            runtime === 'local' &&
            !setup.runner_config &&
            !judge
        )
            throw new WorkbenchError(
                'EVAL_PLAIN_CONFIG_UNSUPPORTED',
                'Another runner on local requires its own runner_config; full permissions on your machine are never implied'
            );
        const {
            runner_config: _config,
            requirements: _requirements,
            workspaces: _workspaces,
            ...base
        } = self.manifest;
        const same = setup.runner === self.manifest.runner;
        let manifest: WorkbenchManifest = {
            ...base,
            runner: setup.runner,
            model:
                same && setup.model === base.model.id
                    ? base.model
                    : { id: setup.model },
            instructions: 'instructions.md',
            skills: [],
            tools: [],
            mcps: [],
            env: {},
            ...(!judge && same && self.manifest.runner_config
                ? { runner_config: self.manifest.runner_config }
                : {}),
            ...(self.manifest.requirements?.memory_gb !== undefined
                ? {
                      requirements: {
                          gpu: false,
                          memory_gb: self.manifest.requirements.memory_gb,
                      },
                  }
                : {}),
        };
        if (runtime !== 'local' && !judge) {
            const image = EvalPlainImage.validate(
                setup.image ?? `images.workbenches.dev/base/${setup.runner}:1.0.0`,
                setup.runner
            );
            const machineClass = declaredRuntimes(self.manifest)[runtime]?.class;
            const { image: _image, docker: _docker, ...plain } = manifest;
            manifest = {
                ...plain,
                runtimes: {
                    [runtime]: {
                        image,
                        ...(machineClass ? { class: machineClass } : {}),
                    },
                },
                ...(plain.runtime ? { image } : {}),
            };
        } else if (runtime === 'local' && setup.image) {
            throw new WorkbenchError(
                'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                `${judge ? 'Judge' : 'Plain'} image overrides require docker, not local`
            );
        }
        const judgeImage =
            setup.image ??
            (judge && !declaredRuntimes(manifest)[runtime]?.image
                ? `images.workbenches.dev/base/${setup.runner}:1.0.0`
                : undefined);
        if (judge && runtime !== 'local' && judgeImage) {
            const machineClass = declaredRuntimes(self.manifest)[runtime]?.class;
            const { docker: _docker, image: _image, ...base } = manifest;
            manifest = {
                ...base,
                runtimes: {
                    [runtime]: {
                        image: judgeImage,
                        ...(machineClass ? { class: machineClass } : {}),
                    },
                },
                ...(base.runtime ? { image: judgeImage } : {}),
            };
        }
        const source = this.packages.swap(
            { ...self, manifest },
            {
                ...(setup.runner_config ? { runner_config: setup.runner_config } : {}),
            }
        );
        const files = new Map(source.files);
        files.set('instructions.md', new Uint8Array());
        files.set(
            'workbench.yml',
            new TextEncoder().encode(this.stringify(source.manifest))
        );
        return { ...source, files };
    }

    async build(
        source: EvalPackage,
        setup: Extract<EvalSetup, { runner: string }>,
        runner: Runner,
        runtime: string,
        route: { provider: string; model: string; connection: string },
        judge = false
    ): Promise<EvalPackage> {
        const own = setup.runner_config !== undefined;
        const policy = runner.evalConfiguration;
        let built: EvalPackageSource = own
            ? {
                  manifest: source.manifest,
                  files: new Map(
                      [...source.files].filter(
                          ([path]) =>
                              path === 'instructions.md' || path.startsWith('setup/')
                      )
                  ),
              }
            : await (judge ? prepareJudge : preparePlain)(source, {
                  model: setup.model,
                  route,
                  catalog: this.catalog,
                  runtime,
                  ...(setup.image ? { plainImage: setup.image } : {}),
                  ...(policy?.forFiles
                      ? { configuration: policy.forFiles.bind(policy) }
                      : {}),
                  packagedProviders: runner.connection.packagedProviders,
              });
        if (
            runtime !== 'local' &&
            (judge || own || runner.name !== this.packages.self.manifest.runner)
        )
            built = await this.unattended(built, runner);
        const files = new Map(built.files);
        files.set(
            'workbench.yml',
            new TextEncoder().encode(this.stringify(built.manifest))
        );
        return {
            manifest: built.manifest,
            files,
            executable: new Set(
                [...source.executable].filter((path) => files.has(path))
            ),
        };
    }

    /** A container protects the machine, so a permission prompt must not decide a result. */
    private async unattended(
        source: EvalPackageSource,
        runner: Runner
    ): Promise<EvalPackageSource> {
        const root = '/target/';
        const memory = new MemoryRunnerFiles().directory('/target');
        for (const [path, bytes] of source.files) memory.file(`${root}${path}`, bytes);
        const configuration = runner.evalConfiguration?.forFiles?.(memory);
        if (!configuration?.unattended)
            throw new WorkbenchError(
                'EVAL_PLAIN_CONFIG_UNSUPPORTED',
                `Runner ${runner.name} does not declare unattended permissions`
            );
        const config = await configuration.unattended(
            source.manifest.runner_config
                ? `${root}${source.manifest.runner_config}`
                : undefined,
            '/target'
        );
        const files = new Map<string, Uint8Array>();
        for (const path of memory.paths())
            if (path.startsWith(root) && (await memory.lstat(path))?.kind === 'file')
                files.set(path.slice(root.length), await memory.readFile(path));
        return {
            manifest: {
                ...source.manifest,
                ...(config ? { runner_config: config.slice(root.length) } : {}),
            },
            files,
        };
    }
}
