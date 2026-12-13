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

const version =
    '(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const reference = new RegExp(
    `^(?:self|[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9]+(?:-[a-z0-9]+)*)(?:@${version})?$`
);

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
            ]);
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
        let packageDirectory: string | undefined;
        if (/^\.\/candidates\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(workbench)) {
            await this.input.path(
                workbench,
                file,
                `${key}.workbench`,
                this.directory,
                'directory'
            );
            packageDirectory = join(this.directory, workbench);
        } else if (!reference.test(workbench))
            this.input.fail(
                file,
                `${key}.workbench`,
                'use self, self@<version>, org/name[@<version>], or ./candidates/<name>'
            );
        else if (workbench === 'self') packageDirectory = this.input.root;
        let skillNames: string[] | undefined;
        if (packageDirectory) {
            const manifestPath = join(packageDirectory, 'workbench.yml');
            const raw = await this.input.yaml(manifestPath);
            try {
                const manifest = new WorkbenchManifestParser().parse(raw);
                skillNames = [];
                for (const skill of manifest.skills) {
                    const path = join(packageDirectory, skill, 'SKILL.md');
                    if ((await this.input.stat(path))?.kind !== 'file')
                        this.input.fail(
                            file,
                            `${key}.skills`,
                            `create ${skill}/SKILL.md`
                        );
                    const source = new TextDecoder().decode(
                        await this.input.files.read(path)
                    );
                    skillNames.push(
                        new WorkbenchManifestParser().parseSkill(
                            source,
                            skill.split('/').at(-1) ?? skill,
                            skill
                        ).name
                    );
                }
            } catch (error) {
                this.input.fail(
                    file,
                    `${key}.workbench`,
                    `fix ${manifestPath.slice(this.input.root.length + 1)}: ${error instanceof Error ? error.message : 'invalid manifest'}`
                );
            }
        }
        const model =
            value.model === undefined
                ? undefined
                : this.input.model(value.model, file, `${key}.model`);
        const instructions =
            value.instructions === undefined
                ? undefined
                : await this.input.path(
                      value.instructions,
                      file,
                      `${key}.instructions`,
                      this.directory,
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
                : await this.input.path(
                      value.runner_config,
                      file,
                      `${key}.runner_config`,
                      this.directory
                  );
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
                    await this.input.path(
                        skill,
                        file,
                        field,
                        this.directory,
                        'directory'
                    );
                    await this.input.path(
                        `${skill}/SKILL.md`,
                        file,
                        field,
                        this.directory,
                        'file'
                    );
                } else if (skillNames && !skillNames.includes(skill))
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
                : await this.input.path(
                      value.runner_config,
                      file,
                      `${key}.runner_config`,
                      this.directory
                  );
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
