import { join } from '../files/paths.js';
import type {
    RunnerEvalConfiguration,
    RunnerEvalConfigurationResult,
} from '../runner.js';
import type { RunnerFiles } from '../types.js';

export class PiEvalConfiguration implements RunnerEvalConfiguration {
    constructor(
        private readonly files: Pick<
            RunnerFiles,
            'readFile' | 'writeFile' | 'mkdir' | 'lstat'
        >
    ) {}

    forFiles(files: RunnerFiles): PiEvalConfiguration {
        return new PiEvalConfiguration(files);
    }

    /** Pi has no permission prompts, so its configuration already runs unattended. */
    async unattended(source: string | undefined): Promise<string | undefined> {
        return source;
    }

    async stage(
        source: string,
        destination: string,
        route: { provider: string; model: string }
    ): Promise<RunnerEvalConfigurationResult> {
        const path = join(source, 'models.json');
        if ((await this.files.lstat(path))?.kind !== 'file') return { kind: 'none' };
        let value: unknown;
        try {
            value = JSON.parse(
                new TextDecoder().decode(await this.files.readFile(path))
            );
        } catch {
            return { kind: 'unsupported' };
        }
        if (!record(value) || !record(value.providers)) return { kind: 'unsupported' };
        const provider = value.providers[route.provider];
        if (provider === undefined) return { kind: 'none' };
        if (
            !record(provider) ||
            Object.keys(provider).some(
                (key) =>
                    ![
                        'baseUrl',
                        'apiKey',
                        'api',
                        'authHeader',
                        'headers',
                        'models',
                        'modelOverrides',
                    ].includes(key)
            )
        )
            return { kind: 'unsupported' };
        const selected: Record<string, unknown> = {};
        for (const key of ['baseUrl', 'apiKey', 'api', 'authHeader', 'headers'])
            if (provider[key] !== undefined) selected[key] = provider[key];
        if (provider.models !== undefined) {
            if (!Array.isArray(provider.models)) return { kind: 'unsupported' };
            const models = provider.models.filter(
                (model: unknown) => record(model) && model.id === route.model
            );
            if (models.some((model: unknown) => !this.model(model)))
                return { kind: 'unsupported' };
            selected.models = models;
        }
        if (provider.modelOverrides !== undefined) {
            if (!record(provider.modelOverrides)) return { kind: 'unsupported' };
            const override = provider.modelOverrides[route.model];
            if (override !== undefined) {
                if (!this.model(override)) return { kind: 'unsupported' };
                selected.modelOverrides = { [route.model]: override };
            }
        }
        const directory = join(destination, 'model-connection');
        if (!this.transport(selected)) return { kind: 'unsupported' };
        await this.files.mkdir(directory, { recursive: true });
        await this.files.writeFile(
            join(directory, 'models.json'),
            JSON.stringify({ providers: { [route.provider]: selected } })
        );
        return {
            kind: 'configuration',
            path: directory,
            connection: true,
            permissions: false,
        };
    }

    private model(value: unknown): boolean {
        return (
            record(value) &&
            Object.keys(value).every((key) =>
                [
                    'id',
                    'name',
                    'api',
                    'reasoning',
                    'input',
                    'cost',
                    'contextWindow',
                    'maxTokens',
                    'headers',
                    'compat',
                ].includes(key)
            )
        );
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
