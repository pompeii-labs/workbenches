import { WorkbenchError } from '../error.js';
import type { EvalV2Case } from './contracts.js';
import type { EvalV2ResolvedSetup } from './resolution.js';

/** Repository answers must not be available through an agent's GitHub token. */
export class EvalV2RepositoryAccess {
    readonly restricted: boolean;
    private readonly variables = ['GITHUB_TOKEN', 'GH_TOKEN'];

    constructor(cases: EvalV2Case[]) {
        this.restricted = cases.some(
            (entry) => entry.workspace && 'repository' in entry.workspace
        );
    }

    check(setup: EvalV2ResolvedSetup): void {
        if (!this.restricted) return;
        for (const variable of this.variables)
            if (setup.package.manifest.env[variable]?.required)
                throw new WorkbenchError(
                    'EVAL_REPOSITORY_ENV_UNSAFE',
                    `Setup ${setup.name} requires ${variable}; remove it for repository cases`
                );
    }

    environment(
        source: Record<string, string | undefined>
    ): Record<string, string | undefined> {
        const result = { ...source };
        if (this.restricted)
            for (const variable of this.variables) delete result[variable];
        return result;
    }
}
