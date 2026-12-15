import { join } from '../../runners/files/paths.js';
import type { EvalCase } from './contracts.js';
import type { EvalFiles } from './files.js';
import { EvalWorkspace } from './workspace.js';

export interface EvalTree {
    files: ReadonlyMap<string, { bytes: Uint8Array; mode: number; link?: string }>;
    directories: ReadonlyMap<string, number>;
}

export interface EvalCommit extends EvalTree {
    repository: string;
    commit: string;
}

/** The host returns object contents, without exposing its fetch mechanism. */
export interface EvalCommits {
    resolve(repository: string, commit: string): Promise<EvalCommit>;
}

/** Owns shared immutable starting trees and resolved answer identities for an eval. */
export class EvalStarting {
    private readonly commits = new Map<string, Promise<EvalCommit>>();

    constructor(
        private readonly source: EvalFiles,
        private readonly directory: string,
        private readonly repositories: EvalCommits
    ) {}

    async resolve(cases: EvalCase[]) {
        const result = new Map<
            string,
            {
                tree: EvalTree;
                workspace?: EvalCommit;
                solution?: EvalCommit;
                mistake?: EvalCommit;
            }
        >();
        for (const entry of cases) {
            const workspace = entry.workspace;
            if (workspace && 'repository' in workspace) {
                const starting = await this.commit(
                    workspace.repository,
                    workspace.commit
                );
                const answers: { solution?: EvalCommit; mistake?: EvalCommit } = {};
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

    private commit(repository: string, commit: string): Promise<EvalCommit> {
        const key = `${repository}@${commit}`;
        let value = this.commits.get(key);
        if (!value) {
            value = this.repositories.resolve(repository, commit);
            this.commits.set(key, value);
        }
        return value;
    }
}
