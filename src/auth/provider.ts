import type { ModelCatalogSnapshot } from '../models/snapshot.js';

/** Resolves a catalog provider's key variable before accepting any input. */
export function providerKeyVariable(
    catalog: ModelCatalogSnapshot,
    provider: string
): string {
    const entry = catalog.providers[provider];
    if (!Object.hasOwn(catalog.providers, provider) || !entry)
        throw new Error(`Unknown model provider: ${provider}`);
    const variable = entry.env[0];
    if (!variable) throw new Error(`Provider ${provider} has no API key variable`);
    return variable;
}
