import { join } from '../files/paths.js';
import type {
    RunnerEvalConfiguration,
    RunnerEvalConfigurationResult,
} from '../runner.js';
import type { RunnerFiles } from '../types.js';
import { OpenCodeGlobalConfiguration } from './globalconfiguration.js';

export class OpenCodeEvalConfiguration implements RunnerEvalConfiguration {
    constructor(
        private readonly files: Pick<
            RunnerFiles,
            'readFile' | 'writeFile' | 'lstat' | 'list'
        >
    ) {}

    forFiles(files: RunnerFiles): OpenCodeEvalConfiguration {
        return new OpenCodeEvalConfiguration(files);
    }

    async unattended(source: string | undefined, destination: string): Promise<string> {
        const folder =
            source && (await this.files.lstat(source))?.kind === 'directory'
                ? source
                : undefined;
        const path = folder ? join(folder, 'opencode.json') : source;
        if (folder && (await this.files.lstat(join(folder, 'opencode.jsonc'))))
            throw new Error('Use opencode.json instead of opencode.jsonc here');
        const value: unknown =
            path && (await this.files.lstat(path))
                ? JSON.parse(new TextDecoder().decode(await this.files.readFile(path)))
                : {};
        if (!record(value)) throw new Error('runner_config must be a JSON object');
        if (source && value.permission !== undefined) return source;
        const target = folder
            ? join(folder, 'opencode.json')
            : join(destination, 'unattended.json');
        await this.files.writeFile(
            target,
            JSON.stringify({ ...value, permission: 'allow' })
        );
        return folder ?? target;
    }

    async localGlobalConfigApplies(
        version: string,
        environment: Record<string, string | undefined>
    ): Promise<boolean> {
        if (!/^(?:opencode\s+)?v?1\./.test(version)) return false;
        return (
            (await new OpenCodeGlobalConfiguration(this.files).detect(environment)) !==
            undefined
        );
    }

    async stage(
        source: string,
        destination: string,
        route: { provider: string; model: string },
        options?: { permissions: boolean }
    ): Promise<RunnerEvalConfigurationResult> {
        const details = await this.files.lstat(source);
        const path =
            details?.kind === 'directory' ? join(source, 'opencode.json') : source;
        if (
            details?.kind === 'directory' &&
            (await this.files.lstat(join(source, 'opencode.jsonc')))
        )
            return { kind: 'unsupported' };
        if ((await this.files.lstat(path))?.kind !== 'file')
            return { kind: 'unsupported' };
        let value: unknown;
        try {
            value = JSON.parse(
                new TextDecoder().decode(await this.files.readFile(path))
            );
        } catch {
            return { kind: 'unsupported' };
        }
        if (!record(value)) return { kind: 'unsupported' };
        const permission = options?.permissions ? value.permission : undefined;
        if (value.provider === undefined)
            return this.write(destination, undefined, permission);
        if (!record(value.provider)) return { kind: 'unsupported' };
        const provider = value.provider[route.provider];
        if (provider === undefined)
            return this.write(destination, undefined, permission);
        if (
            !record(provider) ||
            Object.keys(provider).some(
                (key) =>
                    !['npm', 'name', 'api', 'env', 'options', 'models'].includes(key)
            )
        )
            return { kind: 'unsupported' };
        if (
            typeof provider.npm === 'string' &&
            (provider.npm.startsWith('.') || provider.npm.startsWith('/'))
        )
            return { kind: 'unsupported' };
        if (
            provider.options !== undefined &&
            (!record(provider.options) ||
                Object.keys(provider.options).some(
                    (key) => !['baseURL', 'apiKey', 'headers', 'timeout'].includes(key)
                ))
        )
            return { kind: 'unsupported' };
        if (provider.models !== undefined && !record(provider.models))
            return { kind: 'unsupported' };
        const model = record(provider.models)
            ? provider.models[route.model]
            : undefined;
        if (
            model !== undefined &&
            (!record(model) ||
                Object.keys(model).some(
                    (key) =>
                        ![
                            'id',
                            'name',
                            'limit',
                            'cost',
                            'modalities',
                            'attachment',
                            'reasoning',
                            'tool_call',
                            'temperature',
                        ].includes(key)
                ))
        )
            return { kind: 'unsupported' };
        const selected: Record<string, unknown> = {
            ...provider,
            ...(model === undefined
                ? { models: {} }
                : { models: { [route.model]: model } }),
        };
        if (!this.transport(selected)) return { kind: 'unsupported' };
        return this.write(destination, { [route.provider]: selected }, permission);
    }

    private async write(
        destination: string,
        provider: Record<string, unknown> | undefined,
        permission: unknown
    ): Promise<RunnerEvalConfigurationResult> {
        if (!provider && permission === undefined) return { kind: 'none' };
        const target = join(destination, 'model-connection.json');
        await this.files.writeFile(
            target,
            JSON.stringify({
                ...(provider ? { provider } : {}),
                ...(permission !== undefined ? { permission } : {}),
            })
        );
        return {
            kind: 'configuration',
            path: target,
            connection: provider !== undefined,
            permissions: permission !== undefined,
        };
    }

    private transport(value: unknown): boolean {
        if (typeof value === 'string')
            return !value.startsWith('!') && !value.includes('{file:');
        if (Array.isArray(value))
            return value.every((item: unknown) => this.transport(item));
        return (
            !record(value) || Object.values(value).every((item) => this.transport(item))
        );
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
