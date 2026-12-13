import { WorkbenchPackage } from '../../catalog/package.js';
import { RegistryClient } from '../../registry/client.js';
import { RegistryRequestError } from '../../registry/error.js';
import { RegistryKeyring } from '../../registry/keyring.js';
import { GitHubWorkbenchSource } from '../../sources/index.js';
import { PackagePartition } from '../../workbench/packagepartition.js';
import { WorkbenchError } from '../core/error.js';
import type { EvalV2Registry, EvalV2Release } from '../core/v2/resolution.js';

/** Uses the normal registry authentication and verifies the downloaded bytes. */
export class EvalV2RegistryClient implements EvalV2Registry {
    private readonly cache = new Map<string, Promise<EvalV2Release | undefined>>();
    private readonly client: RegistryClient;

    constructor(
        private readonly home: string,
        client?: RegistryClient
    ) {
        this.client = client ?? new RegistryClient({ home });
    }

    release(reference: string): Promise<EvalV2Release | undefined> {
        let result = this.cache.get(reference);
        if (!result) {
            result = this.load(reference);
            this.cache.set(reference, result);
        }
        return result;
    }

    async previous(
        reference: string,
        version: string
    ): Promise<EvalV2Release | undefined> {
        const parsed = RegistryClient.parseReference(reference);
        if (!parsed) return undefined;
        const latest = await this.client.resolve(parsed);
        if (!latest?.workbenchId) return undefined;
        const token = await new RegistryKeyring(this.home, this.client.apiUrl).select(
            parsed.publisher
        );
        // Only members can list versions, so other people's releases have no known predecessor.
        const listing = await this.client
            .versions(latest.workbenchId, token ?? '')
            .catch((error: unknown) => {
                if (
                    error instanceof RegistryRequestError &&
                    [401, 403, 404].includes(error.status)
                )
                    return undefined;
                throw error;
            });
        if (!listing) return undefined;
        const previous = listing.versions
            .filter(
                (entry) =>
                    !entry.prerelease &&
                    !entry.withdrawn &&
                    !entry.version.split('+')[0]?.includes('-') &&
                    Bun.semver.order(entry.version, version) < 0
            )
            .toSorted((left, right) =>
                Bun.semver.order(right.version, left.version)
            )[0];
        return previous ? this.release(`${reference}@${previous.version}`) : undefined;
    }

    private async load(reference: string): Promise<EvalV2Release | undefined> {
        const parsed =
            RegistryClient.parseVersionReference(reference) ??
            RegistryClient.parseReference(reference);
        if (!parsed)
            throw new WorkbenchError(
                'EVAL_SETUP_UNAVAILABLE',
                `Invalid registry reference: ${reference}`
            );
        const registry = await this.client.resolve(parsed);
        if (!registry) return undefined;
        const source = registry.artifactUrl
            ? await this.client.fetchWorkbench(registry)
            : await new GitHubWorkbenchSource().fetch(
                  registry.source,
                  registry.selector,
                  { revision: registry.revision }
              );
        if (
            WorkbenchPackage.digest(new PackagePartition(source.files).content) !==
            registry.digest
        )
            throw new WorkbenchError(
                'EVAL_SETUP_UNAVAILABLE',
                `Released package digest does not match: ${reference}`
            );
        return {
            reference: `${parsed.publisher}/${parsed.workbench}`,
            version: registry.version,
            package: {
                manifest: source.manifest,
                files: new Map(source.files.map((file) => [file.path, file.bytes])),
                executable: new Set(
                    source.files
                        .filter((file) => file.executable)
                        .map((file) => file.path)
                ),
            },
        };
    }
}
