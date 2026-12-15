import { join } from '../files/paths.js';
import type {
    RunnerEvalConfiguration,
    RunnerEvalConfigurationResult,
} from '../runner.js';
import type { RunnerFiles } from '../types.js';

export class ClaudeCodeEvalConfiguration implements RunnerEvalConfiguration {
    /** Claude Code has no rule for every tool, so each one that asks is named. */
    private static readonly tools = [
        'Bash',
        'Edit',
        'Glob',
        'Grep',
        'Monitor',
        'NotebookEdit',
        'Read',
        'Skill',
        'Task',
        'WebFetch',
        'WebSearch',
        'Workflow',
        'Write',
    ];

    constructor(private readonly files: Pick<RunnerFiles, 'readFile' | 'writeFile'>) {}

    forFiles(files: RunnerFiles): ClaudeCodeEvalConfiguration {
        return new ClaudeCodeEvalConfiguration(files);
    }

    async unattended(source: string | undefined, destination: string): Promise<string> {
        const value: unknown = source
            ? JSON.parse(new TextDecoder().decode(await this.files.readFile(source)))
            : {};
        if (!record(value)) throw new Error('runner_config must be a JSON object');
        if (source && value.permissions !== undefined) return source;
        const path = join(destination, 'unattended.json');
        await this.files.writeFile(
            path,
            JSON.stringify({
                ...value,
                permissions: { allow: ClaudeCodeEvalConfiguration.tools, deny: [] },
            })
        );
        return path;
    }

    async stage(
        source: string,
        destination: string,
        _route: { provider: string; model: string },
        options?: { permissions: boolean }
    ): Promise<RunnerEvalConfigurationResult> {
        if (!options?.permissions) return { kind: 'none' };
        let value: unknown;
        try {
            value = JSON.parse(
                new TextDecoder().decode(await this.files.readFile(source))
            );
        } catch {
            return { kind: 'unsupported' };
        }
        if (!record(value)) return { kind: 'unsupported' };
        if (value.permissions === undefined) return { kind: 'none' };
        if (!record(value.permissions)) return { kind: 'unsupported' };
        const permissions: Record<string, unknown> = {};
        for (const key of ['allow', 'deny']) {
            const rules = value.permissions[key];
            if (rules === undefined) continue;
            if (
                !Array.isArray(rules) ||
                !rules.every((rule: unknown) => typeof rule === 'string' && rule.trim())
            )
                return { kind: 'unsupported' };
            permissions[key] = rules;
        }
        if (!Object.keys(permissions).length) return { kind: 'none' };
        const path = join(destination, 'permissions.json');
        await this.files.writeFile(path, JSON.stringify({ permissions }));
        return { kind: 'configuration', path, connection: false, permissions: true };
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
