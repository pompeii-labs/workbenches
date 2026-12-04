import type { ModelCatalogSnapshot } from '../../models/snapshot.js';
import { MemoryRunnerFiles } from '../../runners/files/memory.js';
import { join } from '../../runners/files/paths.js';
import type {
    RunnerEvalConfiguration,
    RunnerEvalConfigurationResult,
} from '../../runners/runner.js';
import type { RunnerFiles } from '../../runners/types.js';
import type { WorkbenchManifest } from '../../types.js';
import { declaredRuntimes } from '../../workbench/runtimes.js';
import { WorkbenchError } from './error.js';
import { EvalPlainImage } from './plainimage.js';

export interface EvalPackageSource {
    manifest: WorkbenchManifest;
    files: ReadonlyMap<string, Uint8Array>;
}

export interface EvalPackageOptions {
    model: string;
    route: { provider: string; model: string; connection: string };
    catalog: ModelCatalogSnapshot;
    runtime: string;
    plainImage?: string;
    configuration?: (files: RunnerFiles) => Pick<RunnerEvalConfiguration, 'stage'>;
    packagedProviders?: boolean;
}

export interface EvalDerivedPackage {
    manifest: WorkbenchManifest;
    files: ReadonlyMap<string, Uint8Array>;
    connection: boolean;
    permissions: boolean;
}

export function preparePlain(
    source: EvalPackageSource,
    options: EvalPackageOptions
): Promise<EvalDerivedPackage> {
    return derive(source, options, 'plain');
}

export function prepareJudge(
    source: EvalPackageSource,
    options: EvalPackageOptions
): Promise<EvalDerivedPackage> {
    return derive(source, options, 'judge');
}

async function derive(
    source: EvalPackageSource,
    options: EvalPackageOptions,
    role: 'plain' | 'judge'
): Promise<EvalDerivedPackage> {
    const files = new MemoryRunnerFiles().directory('/source').directory('/target');
    for (const [path, bytes] of source.files) files.file(join('/source', path), bytes);
    const { runner_config: config, ...base } = source.manifest;
    let manifest: WorkbenchManifest = {
        ...base,
        instructions: 'instructions.md',
        skills: [],
        tools: [],
        mcps: [],
        model: options.model === base.model.id ? base.model : { id: options.model },
    };
    if (role === 'plain' && options.runtime !== 'local') {
        const image = EvalPlainImage.validate(
            options.plainImage ??
                `images.workbenches.dev/base/${manifest.runner}:1.0.0`,
            manifest.runner
        );
        const machineClass = declaredRuntimes(manifest)[options.runtime]?.class;
        const { docker: _docker, image: _image, ...plain } = manifest;
        manifest = {
            ...plain,
            runtimes: {
                [options.runtime]: {
                    image,
                    ...(machineClass ? { class: machineClass } : {}),
                },
            },
            ...(plain.runtime ? { image } : {}),
        };
    }
    const required =
        !options.catalog.models[options.model] ||
        !options.catalog.providers[options.route.connection];
    let isolated: RunnerEvalConfigurationResult = { kind: 'none' };
    if (config) {
        const adapter = options.configuration?.(files);
        isolated = adapter
            ? await adapter.stage(join('/source', config), '/target', options.route, {
                  permissions: role === 'plain',
              })
            : { kind: options.packagedProviders === false ? 'none' : 'unsupported' };
    }
    if (
        !(isolated.kind === 'none' && !required) &&
        (isolated.kind !== 'configuration' || (required && !isolated.connection))
    )
        throw new WorkbenchError(
            role === 'plain'
                ? 'EVAL_PLAIN_CONFIG_UNSUPPORTED'
                : 'EVAL_JUDGE_ROUTE_UNAVAILABLE',
            `${role === 'plain' ? 'Plain arm' : 'Judge'} cannot separate model connectivity from runner_config for ${options.model} on ${source.manifest.runner} in ${options.runtime}; needs an isolated ${options.route.connection} connection`
        );
    const result = new Map<string, Uint8Array>([['instructions.md', new Uint8Array()]]);
    for (const path of files.paths())
        if (path.startsWith('/target/') && (await files.lstat(path))?.kind === 'file')
            result.set(path.slice('/target/'.length), await files.readFile(path));
    return {
        manifest: {
            ...manifest,
            ...(isolated.kind === 'configuration'
                ? { runner_config: isolated.path.slice('/target/'.length) }
                : {}),
        },
        files: result,
        connection: isolated.kind === 'configuration' && isolated.connection,
        permissions: isolated.kind === 'configuration' && isolated.permissions,
    };
}
