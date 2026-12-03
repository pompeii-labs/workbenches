import type { RunnerConnection } from '../runner.js';
import {
    PI_PACKAGE_VERSION,
    PI_PROVIDER_CAPABILITIES,
    piRouteCandidates,
} from './providers.js';

/**
 * Pi reads the catalog's capabilities for its verified package, or else its
 * built-in map. OpenAI splits into a ChatGPT subscription through
 * `openai-codex` and an API key, each offered only when Pi serves it. Pi has
 * no command-line login, so a subscription is signed in inside Pi itself.
 * Offline, `pi --list-models` lists only the models Pi holds a credential for.
 */
export const piConnection: RunnerConnection = {
    capabilities: (catalog) =>
        catalog.harnesses?.pi?.versions[PI_PACKAGE_VERSION]?.providers ??
        PI_PROVIDER_CAPABILITIES,
    candidates: (route, catalog) =>
        piRouteCandidates(route, piConnection.capabilities(catalog)),
    packagedProviders: false,
    probe: {
        command: ['pi', '--offline', '--list-models'],
        failsClosed: true,
        authenticated(listing, candidates) {
            const available = parsePiModels(listing);
            return candidates.filter((candidate) =>
                available.has(`${candidate.nativeProvider}/${candidate.nativeModel}`)
            );
        },
        /** Pi reads auth.json from its agent folder, here the login place itself. */
        statusEnvironment: (place) => ({ PI_CODING_AGENT_DIR: place }),
        summary(listing) {
            const providers = [
                ...new Set(
                    [...parsePiModels(listing)].map((model) => model.split('/')[0])
                ),
            ].sort();
            return providers.length ? providers.join(', ') : undefined;
        },
    },
    manualSignIn: 'Run pi and sign in with /login',
};

/**
 * The `provider/model` pairs in the listing's table, without its header. Only
 * rows under the header count: signed out, Pi prints a sentence instead.
 */
function parsePiModels(listing: string): Set<string> {
    const models = new Set<string>();
    let table = false;
    for (const line of listing.split(/\r?\n/)) {
        const [provider, model] = line.trim().split(/\s+/);
        if (provider === 'provider') {
            table = true;
            continue;
        }
        if (!table || !provider || !model) continue;
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider)) continue;
        if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(model)) continue;
        models.add(`${provider}/${model}`);
    }
    return models;
}
