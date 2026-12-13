import { join } from '../../../runners/files/paths.js';
import { EvalV2Checks } from './checks.js';
import type { EvalV2Answer, EvalV2Case, EvalV2Workspace } from './contracts.js';
import type { EvalV2Input } from './input.js';

export class EvalV2Cases {
    constructor(
        private readonly input: EvalV2Input,
        private readonly directory: string
    ) {}

    async load(): Promise<EvalV2Case[]> {
        const root = join(this.directory, 'cases');
        if ((await this.input.stat(root))?.kind !== 'directory')
            this.input.fail(
                'evals/eval.yml',
                'cases',
                'create cases/<name>/case.yml',
                'EVAL_CASE_INVALID'
            );
        const cases: EvalV2Case[] = [];
        for (const name of (await this.input.files.list(root)).toSorted()) {
            if (name.startsWith('.')) continue;
            const directory = join(root, name);
            const file = join(directory, 'case.yml');
            this.input.name(name, file, 'cases', 'EVAL_CASE_NAME_INVALID');
            if ((await this.input.stat(directory))?.kind !== 'directory')
                this.input.fail(
                    file,
                    'cases',
                    'use a case folder',
                    'EVAL_CASE_INVALID'
                );
            const value = this.input.mapping(await this.input.yaml(file), file, '$', [
                'prompt',
                'workspace',
                'timeout',
                'solution',
                'mistake',
                'checks',
                'steps',
            ]);
            const timeoutMinutes = this.timeout(value.timeout, file, 'timeout', 30);
            const workspace = await this.workspace(value.workspace, file);
            const common = {
                name,
                directory,
                timeoutMinutes,
                ...(workspace ? { workspace } : {}),
            };
            if (value.steps !== undefined) {
                for (const key of ['prompt', 'checks', 'solution', 'mistake'])
                    if (value[key] !== undefined)
                        this.input.fail(
                            file,
                            key,
                            'remove this key when using steps',
                            'EVAL_CASE_INVALID'
                        );
                if (!Array.isArray(value.steps) || !value.steps.length)
                    this.input.fail(
                        file,
                        'steps',
                        'provide at least one step',
                        'EVAL_CASE_INVALID'
                    );
                const steps = value.steps.map((entry, index) => {
                    const key = `steps[${index}]`;
                    const step = this.input.mapping(entry, file, key, [
                        'prompt',
                        'checks',
                        'timeout',
                    ]);
                    return {
                        prompt: this.input.text(step.prompt, file, `${key}.prompt`),
                        checks: new EvalV2Checks(this.input).read(
                            step.checks,
                            file,
                            `${key}.checks`
                        ),
                        timeoutMinutes: this.timeout(
                            step.timeout,
                            file,
                            `${key}.timeout`,
                            timeoutMinutes
                        ),
                    };
                });
                cases.push({ ...common, steps });
            } else {
                const solution = await this.answer(
                    value.solution,
                    file,
                    directory,
                    'solution',
                    workspace
                );
                const mistake = await this.answer(
                    value.mistake,
                    file,
                    directory,
                    'mistake',
                    workspace
                );
                cases.push({
                    ...common,
                    prompt: this.input.text(value.prompt, file, 'prompt'),
                    checks: new EvalV2Checks(this.input).read(
                        value.checks,
                        file,
                        'checks'
                    ),
                    ...(solution ? { solution } : {}),
                    ...(mistake ? { mistake } : {}),
                });
            }
        }
        if (!cases.length)
            this.input.fail(
                'evals/eval.yml',
                'cases',
                'create at least one cases/<name>/case.yml',
                'EVAL_CASE_INVALID'
            );
        return cases;
    }

    private timeout(
        value: unknown,
        file: string,
        key: string,
        fallback: number
    ): number {
        if (value === undefined) return fallback;
        const match = typeof value === 'string' ? /^([0-9]+)(m|h)$/.exec(value) : null;
        const minutes = Number(match?.[1]) * (match?.[2] === 'h' ? 60 : 1);
        if (!match || !Number.isSafeInteger(minutes) || minutes < 1)
            this.input.fail(
                file,
                key,
                'use whole minutes or hours, for example 30m or 2h',
                'EVAL_CASE_INVALID'
            );
        return minutes;
    }

    private commit(value: unknown, file: string, key: string): string {
        if (typeof value !== 'string')
            this.input.fail(
                file,
                key,
                'quote the commit as text, for example commit: "21832921"',
                'EVAL_CASE_INVALID'
            );
        if (!/^[a-f0-9]{7,40}$/.test(value))
            this.input.fail(
                file,
                key,
                'use a quoted 7 to 40 character lowercase hexadecimal commit',
                'EVAL_CASE_INVALID'
            );
        return value;
    }

    private async workspace(
        value: unknown,
        file: string
    ): Promise<EvalV2Workspace | undefined> {
        if (value === undefined) return undefined;
        const workspace = this.input.mapping(value, file, 'workspace', [
            'fixture',
            'repository',
            'commit',
        ]);
        if (workspace.fixture !== undefined) {
            if (workspace.repository !== undefined || workspace.commit !== undefined)
                this.input.fail(
                    file,
                    'workspace',
                    'choose fixture or repository with commit, not both',
                    'EVAL_CASE_INVALID'
                );
            const fixture = this.input.name(
                workspace.fixture,
                file,
                'workspace.fixture'
            );
            if (
                (await this.input.stat(join(this.directory, 'fixtures', fixture)))
                    ?.kind !== 'directory'
            )
                this.input.fail(
                    file,
                    'workspace.fixture',
                    `create fixtures/${fixture}/`,
                    'EVAL_FIXTURE_UNKNOWN'
                );
            await this.input.path(
                `fixtures/${fixture}`,
                file,
                'workspace.fixture',
                this.directory,
                'directory'
            );
            return { fixture };
        }
        const repository = this.input.text(
            workspace.repository,
            file,
            'workspace.repository'
        );
        if (
            !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repository)
        )
            this.input.fail(
                file,
                'workspace.repository',
                'use owner/name',
                'EVAL_CASE_INVALID'
            );
        return {
            repository,
            commit: this.commit(workspace.commit, file, 'workspace.commit'),
        };
    }

    private async answer(
        value: unknown,
        file: string,
        directory: string,
        key: string,
        workspace?: EvalV2Workspace
    ): Promise<EvalV2Answer | undefined> {
        if (value === undefined) return undefined;
        const answer = this.input.mapping(value, file, key, ['commit', 'patch']);
        if ((answer.commit === undefined) === (answer.patch === undefined))
            this.input.fail(
                file,
                key,
                'choose exactly one of commit or patch',
                'EVAL_CASE_INVALID'
            );
        if (answer.commit !== undefined) {
            if (!workspace || !('repository' in workspace))
                this.input.fail(
                    file,
                    `${key}.commit`,
                    'use a repository workspace or a patch',
                    'EVAL_CASE_INVALID'
                );
            return { commit: this.commit(answer.commit, file, `${key}.commit`) };
        }
        return {
            patch: await this.input.path(
                answer.patch,
                file,
                `${key}.patch`,
                directory,
                'file'
            ),
        };
    }
}
