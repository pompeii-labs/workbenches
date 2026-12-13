import type { RunnerInvocation } from '../../types.js';
import { record } from './json.js';
import type { OpenCodeServer } from './server.js';
import { withTimeout } from './timing.js';

/**
 * OpenCode 1 keeps the model list it was built with until it starts with a newer
 * one on disk, so a model released since then needs that download first.
 */
export class OpenCodeModelList {
    /** Added to the startup limit, for the download. */
    static readonly downloadMs = 20_000;

    constructor(
        private readonly server: OpenCodeServer,
        private readonly timeoutMs: number
    ) {}

    /** Whether the provider is listed without this model. A provider it doesn't list says nothing. */
    async lacks(providerID: string, modelID: string): Promise<boolean> {
        // An unreadable list changes nothing: the prompt reports a model it can't use.
        const body = record(
            await withTimeout(
                this.server.requestJson('/config/providers', { method: 'GET' }),
                'OpenCode did not list its models in time',
                this.timeoutMs
            ).catch(() => undefined)
        );
        const provider = (Array.isArray(body?.providers) ? body.providers : [])
            .map(record)
            .find((entry) => entry?.id === providerID);
        const models = record(provider?.models);
        return models !== undefined && !Object.hasOwn(models, modelID);
    }

    /**
     * Downloads the list before the server starts. The download gets its own state
     * folder, or it would wait a minute for a lock the stopped server still held.
     */
    static refreshed(serve: RunnerInvocation): RunnerInvocation {
        return {
            ...serve,
            command: [
                'sh',
                '-c',
                'state=$(mktemp -d) && XDG_STATE_HOME="$state" opencode models --refresh >/dev/null 2>&1\nrm -rf -- "$state"\nexec "$@"',
                'workbench-opencode-models',
                ...serve.command,
            ],
        };
    }
}
