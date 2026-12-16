import type { ClaudeCodeBilling } from './cost.js';

/** The variables, billing, and credential store of one selected model route. */
export interface ClaudeCodeRoute {
    /** What the route sets in the child. Every other Claude and Anthropic variable is dropped. */
    environment: Record<string, string>;
    billing: ClaudeCodeBilling;
    /** `CLAUDE_SECURESTORAGE_CONFIG_DIR`. Empty reads the person's own Claude Code login. */
    secureStorageDirectory: string;
    /** The key the host reads each generation's charge with, on the OpenRouter route only. */
    openRouterKey?: string;
}

/**
 * Where Claude Code keeps the person's login inside a credential root a host
 * named, as a worker does for a member's sign-in, their local runs, and their
 * docker runs alike.
 */
export function claudeCodeLoginDirectory(root: string): string {
    return `${root.replace(/\/+$/, '')}/claude`;
}

/**
 * The credential store holding the person's login in a runtime: their login
 * place, or none. A run never reads the person's own Claude Code login.
 */
export function claudeCodeLogin(
    credentialRoot: string | undefined
): string | undefined {
    return credentialRoot ? claudeCodeLoginDirectory(credentialRoot) : undefined;
}

export interface ClaudeCodeRouteRequest {
    /** The catalog provider of the selected route. */
    provider: string;
    /** The runtime the route runs in. */
    runtime: string;
    /** Where a host named the person's sign-ins in that runtime, as a worker does for a member. */
    credentialRoot?: string | undefined;
    /** The runtime environment, filtered to the selected route. */
    environment: Record<string, string | undefined>;
    /** The variables the catalog names for the provider's key. */
    keys: string[];
    /**
     * How `claude auth status` reported the login the route uses: `oauth` for a
     * subscription, `api` for a Console login billed by usage.
     */
    authenticationMethod?: string | undefined;
    /** The session's config directory, which holds no login. */
    configDirectory: string;
}

/**
 * Anthropic-compatible gateways Claude Code reaches through its base URL. The
 * provider key becomes the bearer token and `ANTHROPIC_API_KEY` stays empty,
 * because Claude Code would otherwise prefer it. Claude Code prices OpenRouter
 * models from its own Anthropic rates, so that route is billed at what
 * OpenRouter reports it charged instead.
 */
const gateways: Record<string, string> = {
    // https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration
    openrouter: 'https://openrouter.ai/api',
    // https://vercel.com/docs/ai-gateway/coding-agents/claude-code
    vercel: 'https://ai-gateway.vercel.sh/claude-code',
};

/**
 * The route policy. An Anthropic key is an API route. Without one, Anthropic
 * uses the person's login in their login place. That login is a subscription
 * only when `claude auth status` reported `oauth`; a Console login, or one it
 * did not report, is billed by usage. A runtime without a login place needs an
 * API key. Only the
 * Anthropic routes without a key read the person's login; every other route
 * points the credential store at the empty session config directory, so a
 * cached login can never reach a gateway.
 */
export function claudeCodeRoute(request: ClaudeCodeRouteRequest): ClaudeCodeRoute {
    const key = request.keys
        .map((name) => request.environment[name]?.trim())
        .find((value): value is string => Boolean(value));
    const isolated = request.configDirectory;
    const gateway = gateways[request.provider];
    if (gateway) {
        if (!key) {
            throw new Error(
                `Claude Code needs ${request.keys.join(' or ') || 'a key'} for the ${request.provider} route`
            );
        }
        const openRouter = request.provider === 'openrouter';
        return {
            environment: {
                ANTHROPIC_BASE_URL: gateway,
                ANTHROPIC_AUTH_TOKEN: key,
                ANTHROPIC_API_KEY: '',
            },
            billing: openRouter ? 'charged' : 'metered',
            secureStorageDirectory: isolated,
            ...(openRouter ? { openRouterKey: key } : {}),
        };
    }
    if (request.provider !== 'anthropic') {
        throw new Error(`Claude Code cannot reach model provider ${request.provider}`);
    }
    if (key) {
        return {
            environment: { ANTHROPIC_API_KEY: key },
            billing: 'metered',
            secureStorageDirectory: isolated,
        };
    }
    const login = claudeCodeLogin(request.credentialRoot);
    if (login === undefined) {
        throw new Error(
            `Claude Code on the ${request.runtime} runtime needs ANTHROPIC_API_KEY or a sign-in`
        );
    }
    return {
        environment: {},
        billing: request.authenticationMethod === 'oauth' ? 'subscription' : 'metered',
        secureStorageDirectory: login,
    };
}
