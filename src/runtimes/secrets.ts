import { AuthKeys } from '../auth/keys.js';
import { workbenchHome } from '../storage.js';

/** The sandbox providers that need a host-only API key. */
export type RuntimeKeyProvider = 'e2b' | 'daytona';

/**
 * Host-only sandbox provisioning keys, kept in the same private key store as
 * model keys. They provision sandboxes from this host and never reach a run.
 */
export class RuntimeSecretStore {
    /** What each provider's key is called to a person and in the environment. */
    static readonly providers = {
        e2b: { label: 'E2B', variable: 'E2B_API_KEY' },
        daytona: { label: 'Daytona', variable: 'DAYTONA_API_KEY' },
    } as const;

    readonly #keys: AuthKeys;

    constructor(readonly home = workbenchHome()) {
        this.#keys = new AuthKeys(home);
    }

    /** The provider's key from `environment`, else the key saved in its Workbench home. */
    static key(
        provider: RuntimeKeyProvider,
        environment: Record<string, string | undefined>
    ): string | undefined {
        return new RuntimeSecretStore(workbenchHome(environment)).#keys.key(
            RuntimeSecretStore.providers[provider].variable,
            environment
        );
    }

    /** The key saved for the provider, ignoring the environment. */
    key(provider: RuntimeKeyProvider): string | undefined {
        return this.#keys.key(RuntimeSecretStore.providers[provider].variable, {});
    }

    save(provider: RuntimeKeyProvider, key: string): void {
        this.#keys.save(RuntimeSecretStore.providers[provider].variable, key.trim());
    }

    remove(provider: RuntimeKeyProvider): void {
        this.#keys.remove(RuntimeSecretStore.providers[provider].variable);
    }
}
