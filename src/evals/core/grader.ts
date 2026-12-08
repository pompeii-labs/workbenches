import { quote } from '../../runtimes/staging/shell.js';
import { EvalCheckFiles } from './checkfiles.js';
import type { EvalCase } from './contracts.js';
import { WorkbenchError } from './error.js';
import type { EvalBundle, EvalFiles } from './files.js';
import { GradeResult } from './grade.js';

export interface EvalGradingRuntime {
    workspaceDirectory: string;
    stage?(
        bundle: EvalBundle
    ): Promise<{ directory: string; release(): Promise<void> }>;
    run(
        command: string[],
        timeoutMs: number
    ): Promise<{ code: number; stdout: string }>;
    read(path: string): Promise<Uint8Array | undefined>;
}

/** Runs checks in the discarded grading workspace, keeping grading files inside Git metadata. */
export class EvalGrader {
    constructor(
        private readonly files: EvalFiles,
        private readonly runtime: EvalGradingRuntime
    ) {}

    async grade(entry: EvalCase): Promise<GradeResult> {
        if (!this.runtime.stage)
            throw new WorkbenchError(
                'EVAL_CHECK_STAGING_UNAVAILABLE',
                'Runtime cannot stage hidden check files'
            );
        const bundle = new EvalCheckFiles(this.files, entry.checkFiles ?? []);
        let grade: GradeResult | undefined;
        let failure: WorkbenchError | undefined;
        let staged:
            | Awaited<ReturnType<NonNullable<EvalGradingRuntime['stage']>>>
            | undefined;
        try {
            staged = await this.runtime.stage(await bundle.prepare(entry.check));
            grade = await this.execute(entry, staged.directory);
        } catch (error) {
            failure =
                error instanceof WorkbenchError
                    ? error
                    : new WorkbenchError(
                          'EVAL_CHECK_INFRA',
                          `Runtime could not stage or execute the check bundle: ${error instanceof Error ? error.message : String(error)}`
                      );
        } finally {
            try {
                await staged?.release();
            } catch {
                failure ??= new WorkbenchError(
                    'EVAL_CHECK_INFRA',
                    'Runtime could not release the check bundle'
                );
            }
        }
        if (failure) throw failure;
        if (!grade)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Check did not return a grade'
            );
        return grade;
    }

    private async execute(entry: EvalCase, directory: string): Promise<GradeResult> {
        const script = [
            'set -eu',
            `test -d ${quote(this.runtime.workspaceDirectory)} && test ! -L ${quote(this.runtime.workspaceDirectory)}`,
            `test -d ${quote(`${this.runtime.workspaceDirectory}/.git`)} && test ! -L ${quote(`${this.runtime.workspaceDirectory}/.git`)}`,
            `root=$(mktemp -d ${quote(`${this.runtime.workspaceDirectory}/.git/workbench-eval-check-XXXXXX`)})`,
            'trap \'rm -rf "$root"\' EXIT HUP INT TERM',
            `cp -R ${quote(`${directory}/.`)} "$root/"`,
            'chmod u+rwx "$root"',
            'mkdir -p "$root/check-files"',
            'chmod -R u+rwX "$root/check-files"',
            'sh "$root/directories"',
            'chmod 700 "$root/check"',
            `cd ${quote(this.runtime.workspaceDirectory)}`,
            'set +e',
            'WORKBENCH_EVAL_RESULT="$root/result.json" "$root/check" > "$root/output" 2>&1',
            'code=$?',
            'set -e',
            'printf "%s\\n" "$code"',
            `if test -e "$root/result.json" || test -L "$root/result.json"; then printf "present\\n"; test -f "$root/result.json"; cp "$root/result.json" ${quote(`${this.runtime.workspaceDirectory}/.git/workbench-eval-result.json`)}; cat "$root/result.json"; else printf "absent\\n"; fi`,
        ].join('\n');
        const { code, stdout } = await this.runtime.run(
            ['sh', '-c', script],
            entry.timeoutMinutes * 60000
        );
        if (code !== 0)
            throw new WorkbenchError(
                'EVAL_CHECK_INFRA',
                'Check workspace preparation failed'
            );
        const newline = stdout.indexOf('\n');
        const exit = Number(stdout.slice(0, newline));
        if (
            newline < 0 ||
            !/^\d{1,3}$/.test(stdout.slice(0, newline)) ||
            !Number.isInteger(exit) ||
            exit > 255
        )
            throw new WorkbenchError('EVAL_CHECK_INFRA', 'Missing check exit status');
        const payload = stdout.slice(newline + 1);
        if (payload === 'absent\n') return GradeResult.parse(undefined, exit);
        if (!payload.startsWith('present\n'))
            throw new WorkbenchError('EVAL_CHECK_INFRA', 'Missing check result status');
        const bytes = await this.runtime.read(
            `${this.runtime.workspaceDirectory}/.git/workbench-eval-result.json`
        );
        const body =
            bytes === undefined
                ? ''
                : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        let result: unknown;
        try {
            result = JSON.parse(body);
        } catch {
            throw new WorkbenchError('EVAL_GRADE_INVALID', 'Check result is not JSON');
        }
        return GradeResult.parse(result, exit);
    }
}
