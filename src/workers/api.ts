import { WORKBENCH_USER_AGENT } from '../user-agent.js';
import { isRecord } from './protocol.js';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class WorkerApiError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message);
        this.name = 'WorkerApiError';
    }
}

/**
 * The workbenches.dev worker API. Worker keys, run tokens, and the CLI's own
 * login key are sent only as bearer credentials to the API origin and never
 * logged.
 */
export class WorkerApi {
    readonly apiUrl: string;
    readonly #fetch: Fetch;

    constructor(apiUrl: string, fetcher: Fetch = fetch) {
        this.apiUrl = apiUrl.replace(/\/+$/, '');
        this.#fetch = fetcher;
    }

    /** The WebSocket endpoint, on the API origin. */
    get connectUrl(): string {
        const url = new URL(`${this.apiUrl}/v1/workers/connect`);
        url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
        return url.toString();
    }

    /** Registers a worker with the CLI's login key; the caller becomes its owner. */
    async register(
        login: string,
        name: string
    ): Promise<{ id: string; slug: string; key: string }> {
        const value = await this.request('/v1/workers', {
            method: 'POST',
            token: login,
            body: { name },
        });
        if (
            !isRecord(value) ||
            !isRecord(value.worker) ||
            typeof value.worker.id !== 'string' ||
            typeof value.worker.slug !== 'string' ||
            typeof value.key !== 'string' ||
            !value.key.startsWith('wbk_')
        )
            throw malformed();
        return { id: value.worker.id, slug: value.worker.slug, key: value.key };
    }

    async revoke(key: string): Promise<void> {
        await this.request('/v1/workers/self', { method: 'DELETE', token: key });
    }

    async request(
        path: string,
        options: {
            method?: string;
            token?: string;
            body?: unknown;
        } = {}
    ): Promise<unknown> {
        let response: Response;
        try {
            response = await this.#fetch(`${this.apiUrl}${path}`, {
                method: options.method ?? 'GET',
                headers: {
                    Accept: 'application/json',
                    'User-Agent': WORKBENCH_USER_AGENT,
                    ...(options.token
                        ? { Authorization: `Bearer ${options.token}` }
                        : {}),
                    ...(options.body !== undefined
                        ? { 'Content-Type': 'application/json' }
                        : {}),
                },
                ...(options.body !== undefined
                    ? { body: JSON.stringify(options.body) }
                    : {}),
                signal: AbortSignal.timeout(60_000),
            });
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new WorkerApiError(`Could not reach workbenches.dev: ${detail}`, 0);
        }
        const value: unknown = await response.json().catch((error: unknown) => {
            if (error instanceof SyntaxError || !response.ok) return null;
            throw new WorkerApiError('Worker response was interrupted', 0);
        });
        if (!response.ok) {
            const message =
                isRecord(value) && typeof value.message === 'string'
                    ? value.message
                    : isRecord(value) &&
                        isRecord(value.error) &&
                        typeof value.error.message === 'string'
                      ? value.error.message
                      : `Worker request failed (HTTP ${response.status})`;
            throw new WorkerApiError(message, response.status);
        }
        return value;
    }
}

function malformed(): Error {
    return new Error('workbenches.dev returned a malformed worker response');
}
