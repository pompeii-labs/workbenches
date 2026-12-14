import { semverPattern } from '../../../registry/versions.js';
import { join } from '../../../runners/files/paths.js';
import { WorkbenchManifestParser } from '../../../workbench/manifest.js';
import { EvalPlainImage } from '../plainimage.js';
import type {
    EvalV2Member,
    EvalV2Runners,
    EvalV2Setup,
    EvalV2Workbench,
} from './contracts.js';
import type { EvalV2Input } from './input.js';

/** Reads the columns of an eval: Workbenches, plain models and teams. */
export class EvalV2Setups {
    constructor(
        private readonly input: EvalV2Input,
        private readonly directory: string,
        private readonly runners: EvalV2Runners
    ) {}

    async read(
        value: unknown,
        file: string
    ): Promise<Record<string, EvalV2Setup> | undefined> {
        if (value === undefined) return undefined;
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            this.input.fail(file, 'setups', 'provide a mapping of setup names');
        const setups: Record<string, EvalV2Setup> = {};
        for (const [name, entry] of Object.entries(value)) {
            this.input.name(name, file, `setups.${name}`);
            setups[name] = await this.setup(entry, file, `setups.${name}`);
        }
        if (!Object.keys(setups).length)
            this.input.fail(
                file,
                'setups',
                'provide at least one setup or omit setups'
            );
        return setups;
    }

    private async setup(
        value: unknown,
        file: string,
        key: string
    ): Promise<EvalV2Setup> {
        const setup = this.input.mapping(value, file, key, [
            'workbench',
            'runner',
            'model',
            'instructions',
            'skills',
            'runner_config',
            'image',
            'team',
        ]);
        if (setup.workbench === undefined && setup.runner === undefined)
            this.input.fail(
                file,
                `${key}.runner`,
                'add runner for a plain model, or workbench for a Workbench'
            );
        const base =
            setup.workbench !== undefined
                ? await this.workbench(setup, file, key)
                : await this.plain(setup, file, key);
        if (setup.team === undefined) return base;
        if (!Array.isArray(setup.team) || !setup.team.length)
            this.input.fail(
                file,
                `${key}.team`,
                'provide at least one Workbench member'
            );
        const names = new Set<string>();
        const team: EvalV2Member[] = [];
        for (const [index, entry] of setup.team.entries()) {
            const field = `${key}.team[${index}]`;
            const member = this.input.mapping(entry, file, field, [
                'name',
                'workbench',
                'model',
                'instructions',
                'skills',
                'runner_config',
                'runner',
                'image',
                'team',
            ]);
            if (member.team !== undefined)
                this.input.fail(
                    file,
                    `${field}.team`,
                    'remove this key; a team member has no team of its own'
                );
            const parsed = await this.workbench(member, file, field);
            const defaultName = parsed.workbench.split('@')[0]?.split('/').at(-1);
            const name = this.input.name(
                member.name === undefined ? defaultName : member.name,
                file,
                `${field}.name`
            );
            if (names.has(name))
                this.input.fail(
                    file,
                    `${field}.name`,
                    'add a unique name to this team member'
                );
            names.add(name);
            team.push({ ...parsed, name });
        }
        return { ...base, team };
    }

    private async workbench(
        value: Record<string, unknown>,
        file: string,
        key: string
    ): Promise<EvalV2Workbench> {
        for (const forbidden of ['runner', 'image'])
            if (value[forbidden] !== undefined)
                this.input.fail(
                    file,
                    `${key}.${forbidden}`,
                    'put a copy of the package in candidates/ to change this'
                );
        const workbench = this.input.text(value.workbench, file, `${key}.workbench`);
        const packageDirectory = await this.packageDirectory(workbench, file, key);
        const packageSkills = packageDirectory
            ? await this.packageSkills(packageDirectory)
            : undefined;
        const model =
            value.model === undefined
                ? undefined
                : this.input.model(value.model, file, `${key}.model`);
        const instructions =
            value.instructions === undefined
                ? undefined
                : await this.swap(
                      value.instructions,
                      file,
                      `${key}.instructions`,
                      'file'
                  );
        if (instructions && !/\.(?:md|markdown)$/i.test(instructions))
            this.input.fail(
                file,
                `${key}.instructions`,
                'use a Markdown (.md or .markdown) file'
            );
        const runner_config =
            value.runner_config === undefined
                ? undefined
                : await this.swap(value.runner_config, file, `${key}.runner_config`);
        let skills: string[] | undefined;
        if (value.skills !== undefined) {
            if (!Array.isArray(value.skills))
                this.input.fail(
                    file,
                    `${key}.skills`,
                    'use a list of skill names or folder paths'
                );
            skills = [];
            for (const [index, entry] of value.skills.entries()) {
                const field = `${key}.skills[${index}]`;
                const skill = this.input.text(entry, file, field);
                if (skill.includes('/')) {
                    const path = await this.swap(skill, file, field, 'directory');
                    await this.swap(`${path}/SKILL.md`, file, field, 'file');
                    skills.push(path);
                    continue;
                }
                if (packageSkills && !packageSkills.includes(skill))
                    this.input.fail(
                        file,
                        field,
                        `use a skill declared by ${workbench} or a folder path`
                    );
                skills.push(skill);
            }
        }
        return {
            workbench,
            ...(model ? { model } : {}),
            ...(instructions ? { instructions } : {}),
            ...(skills ? { skills } : {}),
            ...(runner_config ? { runner_config } : {}),
        };
    }

    /** Where the package is when it can be read here, undefined for released versions. */
    private async packageDirectory(
        workbench: string,
        file: string,
        key: string
    ): Promise<string | undefined> {
        if (workbench === 'self') return this.input.root;
        if (/^\.\/candidates\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(workbench))
            return join(
                this.directory,
                await this.input.path(
                    workbench,
                    file,
                    `${key}.workbench`,
                    this.directory,
                    'directory'
                )
            );
        const [name = '', version, ...rest] = workbench.split('@');
        if (
            rest.length ||
            (version !== undefined && !semverPattern.test(version)) ||
            !/^(?:self|[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*)$/.test(name)
        )
            this.input.fail(
                file,
                `${key}.workbench`,
                'use self, self@<version>, org/name[@<version>], or ./candidates/<name>'
            );
        return undefined;
    }

    private async packageSkills(directory: string): Promise<string[]> {
        const path = join(directory, 'workbench.yml');
        const source = await this.input.yaml(path);
        const parser = new WorkbenchManifestParser(this.input.parseYaml);
        const invalid = (error: unknown) =>
            this.input.fail(
                path,
                'manifest',
                error instanceof Error ? error.message : 'fix this manifest'
            );
        let declared: string[] = [];
        try {
            declared = parser.parse(source).skills;
        } catch (error) {
            invalid(error);
        }
        const names: string[] = [];
        for (const skill of declared) {
            const skillPath = join(directory, skill, 'SKILL.md');
            if ((await this.input.stat(skillPath))?.kind !== 'file')
                this.input.fail(path, 'skills', `create ${skill}/SKILL.md`);
            const text = new TextDecoder().decode(
                await this.input.files.read(skillPath)
            );
            try {
                names.push(
                    parser.parseSkill(text, skill.split('/').at(-1) ?? skill, skill)
                        .name
                );
            } catch (error) {
                invalid(error);
            }
        }
        return names;
    }

    /** A swap becomes part of what the agent sees, so it can't reach cases or fixtures. */
    private async swap(
        value: unknown,
        file: string,
        key: string,
        kind?: 'file' | 'directory'
    ): Promise<string> {
        const path = await this.input.path(value, file, key, this.directory, kind);
        if (!/^(?:variants|candidates)\/./.test(path))
            this.input.fail(
                file,
                key,
                'use a path inside variants/ or candidates/',
                'EVAL_PATH_INVALID'
            );
        return path;
    }

    private async plain(value: Record<string, unknown>, file: string, key: string) {
        for (const forbidden of ['instructions', 'skills'])
            if (value[forbidden] !== undefined)
                this.input.fail(
                    file,
                    `${key}.${forbidden}`,
                    'remove this key; a plain model has no instructions or skills'
                );
        const runner = this.input.text(value.runner, file, `${key}.runner`);
        if (!this.runners.find(runner))
            this.input.fail(file, `${key}.runner`, 'use a runner known to this engine');
        const model = this.input.model(value.model, file, `${key}.model`);
        const runner_config =
            value.runner_config === undefined
                ? undefined
                : await this.swap(value.runner_config, file, `${key}.runner_config`);
        let image: string | undefined;
        if (value.image !== undefined) {
            try {
                image = EvalPlainImage.validate(value.image, runner);
            } catch {
                this.input.fail(
                    file,
                    `${key}.image`,
                    'use a versioned platform base image matching this runner',
                    'EVAL_PLAIN_IMAGE_UNSUPPORTED'
                );
            }
        }
        return {
            runner,
            model,
            ...(runner_config ? { runner_config } : {}),
            ...(image ? { image } : {}),
        };
    }
}
