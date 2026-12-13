import type { ModelCatalogSnapshot } from '../../../models/snapshot.js';
import { MemoryRunnerFiles } from '../../../runners/files/memory.js';
import type { Runner } from '../../../runners/runner.js';
import type { WorkbenchManifest } from '../../../types.js';
import { declaredRuntimes } from '../../../workbench/runtimes.js';
import { WorkbenchError } from '../error.js';
import { preparePlain } from '../package.js';
import { EvalPlainImage } from '../plainimage.js';
import type { EvalV2Setup } from './contracts.js';
import type { EvalV2Package, EvalV2Packages } from './packages.js';

/** Builds expertise-free packages using each runner's declared isolation policy. */
export class EvalV2Plain {
    constructor(
        private readonly packages: EvalV2Packages,
        private readonly catalog: ModelCatalogSnapshot,
        private readonly stringify: (value: unknown) => string
    ) {}

    source(
        setup: Extract<EvalV2Setup, { runner: string }>,
        runtime: string
    ): EvalV2Package {
        const self = this.packages.self;
        if (!declaredRuntimes(self.manifest)[runtime])
            throw new WorkbenchError(
                'EVAL_RUNTIME_UNSUPPORTED',
                `Declare runtime ${runtime} in the evaluated package`
            );
        if (
            setup.runner !== self.manifest.runner &&
            runtime === 'local' &&
            !setup.runner_config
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
            ...(same && self.manifest.runner_config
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
        if (runtime !== 'local') {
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
        } else if (setup.image) {
            throw new WorkbenchError(
                'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                'Plain image overrides require docker, not local'
            );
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
        source: EvalV2Package,
        setup: Extract<EvalV2Setup, { runner: string }>,
        runner: Runner,
        runtime: string,
        route: { provider: string; model: string; connection: string }
    ): Promise<EvalV2Package> {
        const policy = runner.evalConfiguration;
        const result = await preparePlain(source, {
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
        let manifest = result.manifest;
        const files = new Map(result.files);
        if (runner.name !== this.packages.self.manifest.runner && runtime !== 'local') {
            const memory = new MemoryRunnerFiles().directory('/target');
            for (const [path, bytes] of files) memory.file(`/target/${path}`, bytes);
            const configuration = policy?.forFiles?.(memory);
            if (!configuration?.unattended)
                throw new WorkbenchError(
                    'EVAL_PLAIN_CONFIG_UNSUPPORTED',
                    `Runner ${runner.name} does not declare unattended permissions`
                );
            const path = await configuration.unattended(
                manifest.runner_config
                    ? `/target/${manifest.runner_config}`
                    : undefined,
                '/target'
            );
            if (path)
                manifest = {
                    ...manifest,
                    runner_config: path.slice('/target/'.length),
                };
            for (const path of memory.paths())
                if (
                    path.startsWith('/target/') &&
                    (await memory.lstat(path))?.kind === 'file'
                )
                    files.set(
                        path.slice('/target/'.length),
                        await memory.readFile(path)
                    );
        }
        files.set('workbench.yml', new TextEncoder().encode(this.stringify(manifest)));
        return { manifest, files, executable: new Set() };
    }
}
