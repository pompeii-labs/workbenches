import { join } from '../../../runners/files/paths.js';
import type { EvalFiles } from '../files.js';
import { EvalWorkspace } from '../workspace.js';
import type { EvalV2Case } from './contracts.js';

export interface EvalV2Tree {
    files: ReadonlyMap<string, { bytes: Uint8Array; mode: number; link?: string }>;
    directories: ReadonlyMap<string, number>;
}

export interface EvalV2Commit extends EvalV2Tree {
    repository: string;
    commit: string;
}

/** The host returns object contents, without exposing its fetch mechanism. */
export interface EvalV2Commits {
    resolve(repository: string, commit: string): Promise<EvalV2Commit>;
}

/** Owns shared immutable starting trees and resolved answer identities for an eval. */
export class EvalV2Starting {
    private readonly commits = new Map<string, Promise<EvalV2Commit>>();

    constructor(
        private readonly source: EvalFiles,
        private readonly directory: string,
        private readonly repositories: EvalV2Commits
    ) {}

    async resolve(cases: EvalV2Case[]) {
        const result = new Map<
            string,
            {
                tree: EvalV2Tree;
                workspace?: EvalV2Commit;
                solution?: EvalV2Commit;
                mistake?: EvalV2Commit;
            }
        >();
        for (const entry of cases) {
            const workspace = entry.workspace;
            if (workspace && 'repository' in workspace) {
                const starting = await this.commit(
                    workspace.repository,
                    workspace.commit
                );
                const answers: { solution?: EvalV2Commit; mistake?: EvalV2Commit } = {};
                if (!('steps' in entry))
                    for (const key of ['solution', 'mistake'] as const) {
                        const answer = entry[key];
                        if (answer && 'commit' in answer)
                            answers[key] = await this.commit(
                                workspace.repository,
                                answer.commit
                            );
                    }
                result.set(entry.name, {
                    tree: starting,
                    workspace: starting,
                    ...answers,
                });
            } else {
                const tree = await new EvalWorkspace(this.source).describe(
                    workspace
                        ? join(this.directory, 'fixtures', workspace.fixture)
                        : undefined
                );
                result.set(entry.name, { tree });
            }
        }
        return result;
    }

    private commit(repository: string, commit: string): Promise<EvalV2Commit> {
        const key = `${repository}@${commit}`;
        let value = this.commits.get(key);
        if (!value) {
            value = this.repositories.resolve(repository, commit);
            this.commits.set(key, value);
        }
        return value;
    }
}
