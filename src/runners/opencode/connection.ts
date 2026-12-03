import type { ModelCatalogHarnessProviderRoute } from '../../models/index.js';
import type { RunnerConnection } from '../runner.js';
import { CLAUDE_AGENT_PROVIDER, claudeAgentCandidate } from './claudeagent.js';

/** The OpenCode release whose provider capabilities Workbench reads from the catalog. */
const OPENCODE_CATALOG_VERSION = '1.18.30';

/**
 * OpenCode reads the catalog's capabilities for its verified release, or else
 * signs in natively to every catalog provider. OpenAI offers a ChatGPT
 * subscription, through a browser on this host and headless elsewhere. A
 * route's provider is OpenCode's own, and `opencode auth list` shows which
 * providers hold a credential. `opencode auth login` signs in on the host, and
 * a first run can finish a sign-in inside the run.
 */
export const openCodeConnection: RunnerConnection = {
    delegated: {
        runner: 'claude-code',
        nativeProvider: CLAUDE_AGENT_PROVIDER,
        runtimes: ['local', 'docker'],
    },
    capabilities: (catalog) =>
        catalog.harnesses?.opencode?.versions[OPENCODE_CATALOG_VERSION]?.providers ??
        (Object.fromEntries(
            Object.keys(catalog.providers).map((provider) => [
                provider,
                [
                    {
                        native_provider: provider,
                        auth: ['native'],
                    },
                ],
            ])
        ) as Record<string, ModelCatalogHarnessProviderRoute[]>),
    candidates: (route) => [
        {
            provider: route.provider,
            nativeProvider: route.provider,
            nativeModel: route.model,
        },
        // Claude Code keeps the login for this native route.
        ...(route.provider === 'anthropic' ? [claudeAgentCandidate(route)] : []),
    ],
    packagedProviders: true,
    probe: {
        // OpenCode 2 lists credentials as JSON, and without --standalone from the
        // person's background service, which may hold another credential store
        // or not start at all. OpenCode 1 rejects both flags and lists text.
        command: [
            'sh',
            '-c',
            'listing=$(opencode auth list --format json --standalone 2>/dev/null) && printf "%s\\n" "$listing" || exec opencode auth list',
            'workbench-opencode',
        ],
        failsClosed: false,
        authenticated(listing, candidates) {
            const credentials = openCodeCredentials(listing);
            return candidates.flatMap((candidate) => {
                // Claude Code keeps that login, so only its own probe confirms it.
                if (candidate.nativeProvider === CLAUDE_AGENT_PROVIDER) return [];
                const method = credentials.get(normalizeProvider(candidate.provider));
                return method ? [{ ...candidate, authenticationMethod: method }] : [];
            });
        },
        summary(listing) {
            const providers = [...openCodeCredentials(listing).keys()].sort();
            return providers.length ? providers.join(', ') : undefined;
        },
    },
    manualSignIn: 'Run wb auth signin opencode',
};

export function isOpenCodeV2(version: string): boolean {
    return /^(?:opencode\s+)?v?2\./.test(version.trim());
}

/**
 * The providers holding a credential, by their method. OpenCode 2 lists them
 * as JSON, each integration with its connections; OpenCode 1 as text, where
 * each `●` line names a provider, then its method last.
 */
function openCodeCredentials(listing: string): Map<string, string> {
    return jsonCredentials(listing) ?? textCredentials(listing);
}

function jsonCredentials(listing: string): Map<string, string> | undefined {
    const start = listing.indexOf('[');
    const end = listing.lastIndexOf(']');
    if (start < 0 || end < start) return undefined;
    let integrations: unknown;
    try {
        integrations = JSON.parse(listing.slice(start, end + 1));
    } catch {
        return undefined;
    }
    if (
        !Array.isArray(integrations) ||
        !integrations.every((integration) => typeof integration?.id === 'string')
    )
        return undefined;
    const credentials = new Map<string, string>();
    for (const integration of integrations) {
        const id = integration.id;
        const connections = integration.connections;
        if (!Array.isArray(connections)) continue;
        const methods = connections.map((connection) => connection?.method);
        if (methods.length === 0) continue;
        credentials.set(
            normalizeProvider(id),
            methods.includes('oauth') ? 'oauth' : 'api'
        );
    }
    return credentials;
}

function textCredentials(listing: string): Map<string, string> {
    const credentials = new Map<string, string>();
    for (const line of listing
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)) {
        if (!line.startsWith('●')) {
            const match = line.match(
                /^(.+?)\s{2,}(OAuth|API key|External)\s{2,}(stored|environment)\s*$/i
            );
            if (match)
                credentials.set(
                    normalizeProvider(match[1] ?? ''),
                    match[2]?.toLowerCase() === 'oauth' ? 'oauth' : 'api'
                );
            continue;
        }
        const parts = line.slice(1).trim().split(/\s+/);
        const method = parts.pop()?.toLowerCase();
        const provider = normalizeProvider(parts.join(' '));
        if (provider && method) credentials.set(provider, method);
    }
    return credentials;
}

function normalizeProvider(value: string): string {
    return value.toLowerCase().replaceAll(/[^a-z0-9]/g, '');
}
