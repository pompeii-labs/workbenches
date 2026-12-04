import { join } from '../files/paths.js';
import type { RunnerFiles } from '../types.js';

const loadedEntries = new Set([
    'config.json',
    'opencode.json',
    'opencode.jsonc',
    'AGENTS.md',
    'plugin',
    'plugins',
    'skill',
    'skills',
    'agent',
    'agents',
    'command',
    'commands',
    'mode',
    'modes',
]);

/** Detects OpenCode 1's global inputs by entry name, never by file contents. */
export class OpenCodeGlobalConfiguration {
    constructor(private readonly files: Pick<RunnerFiles, 'list'>) {}

    async detect(
        environment: Record<string, string | undefined>
    ): Promise<string | undefined> {
        const config =
            environment.XDG_CONFIG_HOME ||
            (environment.HOME ? join(environment.HOME, '.config') : undefined);
        if (!config) return undefined;
        const directory = join(config, 'opencode');
        const entries = await this.files.list(directory).catch((error: unknown) => {
            if (
                error instanceof Error &&
                'code' in error &&
                (error.code === 'ENOENT' || error.code === 'ENOTDIR')
            )
                return [];
            throw error;
        });
        return entries.some((entry) => loadedEntries.has(entry))
            ? directory
            : undefined;
    }
}
