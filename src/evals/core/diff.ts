import { quote } from '../../runtimes/staging/shell.js';
import { WorkbenchError } from './error.js';

export interface EvalDiffRuntime {
    workspaceDirectory: string;
    environment: Record<string, string | undefined>;
    pathFor(path: string): string;
    execute(input: {
        command: string[];
        cwd: string;
        env: Record<string, string | undefined>;
    }): Promise<{ code: number; stdout: string }>;
}

export class EvalDiff {
    constructor(private readonly runtime: EvalDiffRuntime) {}

    async against(baseline: string, baselineDirectory: string): Promise<string> {
        if (!/^[a-f0-9]{40,64}$/.test(baseline))
            throw new WorkbenchError(
                'EVAL_BASELINE_INVALID',
                'Invalid starting commit'
            );
        const result = await this.runtime.execute({
            command: [
                'sh',
                '-c',
                [
                    'set -eu',
                    'root=$(mktemp -d /tmp/workbench-eval-diff-XXXXXX)',
                    'trap \'rm -rf "$root"\' EXIT HUP INT TERM',
                    `cp -R ${quote(this.runtime.pathFor(baselineDirectory))} "$root/git"`,
                    'chmod -R u+rwX "$root/git"',
                    `git --git-dir="$root/git" --work-tree=${quote(this.runtime.workspaceDirectory)} add --all --force`,
                    `git --git-dir="$root/git" --work-tree=${quote(this.runtime.workspaceDirectory)} diff --cached --binary --no-ext-diff --no-textconv ${baseline} --`,
                ].join('\n'),
            ],
            cwd: this.runtime.workspaceDirectory,
            env: this.runtime.environment,
        });
        if (result.code !== 0)
            throw new WorkbenchError(
                'EVAL_DIFF_FAILED',
                'Could not obtain a complete workspace diff'
            );
        return result.stdout;
    }
}
