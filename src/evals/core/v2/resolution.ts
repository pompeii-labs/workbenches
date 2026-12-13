import { WorkbenchError } from '../error.js';
import type { EvalV2Definition, EvalV2Setup } from './contracts.js';
import type { EvalV2Package, EvalV2Packages } from './packages.js';

export interface EvalV2Release {
    package: EvalV2Package;
    reference: string;
    version: string;
}

/** A registry is injected so resolution works without a filesystem or network. */
export interface EvalV2Registry {
    release(reference: string): Promise<EvalV2Release | undefined>;
    previous(reference: string, version: string): Promise<EvalV2Release | undefined>;
}

export interface EvalV2Source {
    kind: 'self' | 'release' | 'candidate' | 'plain';
    reference: string;
    version?: string;
}

export interface EvalV2ResolvedSetup {
    name: string;
    package: EvalV2Package;
    source: EvalV2Source;
    swaps: Omit<Extract<EvalV2Setup, { workbench: string }>, 'workbench' | 'team'>;
    modelChanged?: boolean;
}

/** Owns reference identity and the implicit next-versus-last comparison. */
export class EvalV2Resolution {
    constructor(
        private readonly packages: EvalV2Packages,
        private readonly registry: EvalV2Registry,
        private readonly digest: (source: EvalV2Package) => Promise<string>,
        private readonly registryName?: string
    ) {}

    async defaults(definition: EvalV2Definition): Promise<{
        setups: Record<string, EvalV2Setup>;
        baseline: string;
        reason?: string;
    }> {
        if (definition.setups)
            return {
                setups: definition.setups,
                baseline:
                    definition.baseline ?? Object.keys(definition.setups)[0] ?? '',
            };
        let release = this.registryName
            ? await this.registry.release(this.registryName)
            : undefined;
        let reason = this.registryName
            ? 'No release is available'
            : 'The registry name is unknown';
        if (release) {
            if (
                (await this.digest(this.packages.clean(release.package))) ===
                (await this.digest(this.packages.self))
            ) {
                release = await this.registry.previous(
                    this.registryName ?? '',
                    release.version
                );
                reason = release
                    ? 'The latest release is identical to self; using the previous release'
                    : 'The latest release is identical to self and there is no previous release';
            } else reason = 'Using the latest release';
        }
        if (release)
            return {
                setups: {
                    next: { workbench: 'self' },
                    last: { workbench: `${release.reference}@${release.version}` },
                },
                baseline: 'last',
                reason,
            };
        return {
            setups: {
                next: { workbench: 'self' },
                plain: {
                    runner: this.packages.self.manifest.runner,
                    model: this.packages.self.manifest.model.id,
                },
            },
            baseline: 'plain',
            reason: `${reason}; comparing with plain`,
        };
    }

    async workbench(
        name: string,
        setup: Extract<EvalV2Setup, { workbench: string }>
    ): Promise<EvalV2ResolvedSetup> {
        const { workbench: reference, team: _team, ...swaps } = setup;
        let source: EvalV2Source;
        let content: EvalV2Package;
        if (reference === 'self') {
            source = { kind: 'self', reference };
            content = this.packages.self;
        } else if (reference.startsWith('./')) {
            source = { kind: 'candidate', reference };
            content = this.packages.candidate(reference);
        } else {
            const target = reference.startsWith('self@')
                ? `${this.identity()}@${reference.slice('self@'.length)}`
                : reference;
            const release = await this.registry.release(target);
            if (!release)
                throw new WorkbenchError(
                    'EVAL_SETUP_UNAVAILABLE',
                    `Release ${target} does not exist or is not accessible; check the version and sign in to its organization`
                );
            source = {
                kind: 'release',
                reference: release.reference,
                version: release.version,
            };
            content = this.packages.clean(release.package);
        }
        return {
            name,
            source,
            swaps,
            modelChanged:
                swaps.model !== undefined && swaps.model !== content.manifest.model.id,
            package: this.packages.swap(content, swaps),
        };
    }

    private identity(): string {
        if (this.registryName) return this.registryName;
        throw new WorkbenchError(
            'EVAL_SETUP_UNAVAILABLE',
            'The registry name for self is unknown; use org/name@<version> instead'
        );
    }
}
