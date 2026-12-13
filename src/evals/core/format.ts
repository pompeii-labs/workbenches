import { join } from '../../runners/files/paths.js';
import { WorkbenchManifestParser } from '../../workbench/manifest.js';
import { declaredRuntimeNames } from '../../workbench/runtimes.js';
import { EvalCheckFiles } from './checkfiles.js';
import type { EvalCase, EvalDefinition, EvalRubric, EvalSplit } from './contracts.js';
import { WorkbenchError } from './error.js';
import type { EvalFiles } from './files.js';
import { EvalPlainImage } from './plainimage.js';

/** Loads the independently versioned authoring contract without preparing a runtime. */
export class EvalFormat {
    constructor(
        private readonly files: EvalFiles,
        private readonly parseYaml: (text: string) => unknown
    ) {}

    async load(packageDirectory: string): Promise<EvalDefinition | undefined> {
        const directory = join(packageDirectory, 'evals');
        if (!(await this.directory(directory))) return undefined;
        const path = join(directory, 'eval.yml');
        if (!(await this.file(path)))
            this.fail('EVAL_CONFIG_MISSING', 'evals/ requires eval.yml');
        const config = await this.yaml(path);
        if (!record(config))
            this.fail('EVAL_CONFIG_INVALID', 'eval.yml must be a mapping');
        if (config.spec !== 1)
            this.fail('EVAL_VERSION_UNSUPPORTED', 'Expected spec: 1');
        if (
            Object.keys(config).some(
                (key) => !['spec', 'run', 'judge', 'compare'].includes(key)
            )
        )
            this.fail('EVAL_CONFIG_INVALID', 'Unknown eval.yml field');
        let judge: { model: string } | undefined;
        if (config.judge !== undefined) {
            if (
                !record(config.judge) ||
                Object.keys(config.judge).some((key) => key !== 'model') ||
                typeof config.judge.model !== 'string' ||
                !/^[^\s/]+\/[^\s]+$/.test(config.judge.model)
            )
                this.fail('EVAL_CONFIG_INVALID', 'judge.model must be provider/model');
            judge = { model: config.judge.model };
        }
        const run = this.run(config.run);
        const compare = this.compare(config.compare);
        const cases: EvalCase[] = [];
        await new EvalCheckFiles(this.files, [
            join(directory, 'check-files'),
        ]).validate();
        const names = new Set<string>();
        for (const split of ['train', 'holdout'] satisfies EvalSplit[]) {
            const splitDirectory = join(directory, split);
            if (!(await this.directory(splitDirectory))) continue;
            for (const name of (await this.files.list(splitDirectory)).toSorted()) {
                if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name))
                    this.fail('EVAL_CASE_NAME_INVALID', `Invalid case name: ${name}`);
                if (names.has(name))
                    this.fail(
                        'EVAL_CASE_DUPLICATE',
                        `Case exists in both splits: ${name}`
                    );
                names.add(name);
                const entry = await this.loadCase(directory, split, name);
                if (entry.rubric && !judge)
                    this.fail(
                        'EVAL_JUDGE_MODEL_MISSING',
                        `${name} has judge.md but no judge.model`
                    );
                cases.push(entry);
            }
        }
        const manifestPath = join(packageDirectory, 'workbench.yml');
        if (await this.file(manifestPath)) {
            const manifest = new WorkbenchManifestParser().parse(
                await this.yaml(manifestPath)
            );
            if (run?.runtime && !declaredRuntimeNames(manifest).includes(run.runtime))
                this.fail(
                    'EVAL_RUNTIME_UNDECLARED',
                    `Workbench ${manifest.name} does not declare runtime: ${run.runtime}. Declared runtimes: ${declaredRuntimeNames(manifest).join(', ')}`
                );
            for (const image of [compare, ...cases.map((entry) => entry.compare)]) {
                if (image === false || image === undefined || image.image === undefined)
                    continue;
                if (
                    declaredRuntimeNames(manifest).includes('local') &&
                    !declaredRuntimeNames(manifest).includes('docker')
                )
                    this.fail(
                        'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                        'compare.image is not supported on the local runtime; the comparison measures expertise only, not the runtime.'
                    );
                EvalPlainImage.validate(image.image, manifest.runner);
            }
        }
        return {
            spec: 1,
            directory,
            cases,
            ...(judge ? { judge } : {}),
            ...(run ? { run } : {}),
            ...(compare !== undefined ? { compare } : {}),
        };
    }

    private async loadCase(
        root: string,
        split: EvalSplit,
        name: string
    ): Promise<EvalCase> {
        const directory = join(root, split, name);
        if (!(await this.directory(directory)))
            this.fail('EVAL_CASE_INVALID', `${split}/${name} must be a directory`);
        if (!(await this.file(join(directory, 'prompt.md'))))
            this.fail('EVAL_PROMPT_MISSING', `${name} requires prompt.md`);
        const check = join(directory, 'check');
        const checkFile = await this.file(check);
        if (!checkFile) this.fail('EVAL_CHECK_MISSING', `${name} requires check`);
        if ((checkFile.mode & 0o111) === 0)
            this.fail('EVAL_CHECK_NOT_EXECUTABLE', `${name}/check must be executable`);
        const checkFiles = [join(root, 'check-files'), join(directory, 'check-files')];
        await new EvalCheckFiles(this.files, checkFiles).validate();
        const configPath = join(directory, 'case.yml');
        const config = (await this.file(configPath)) ? await this.yaml(configPath) : {};
        if (
            !record(config) ||
            Object.keys(config).some(
                (key) => !['fixture', 'timeout_minutes', 'compare'].includes(key)
            )
        )
            this.fail('EVAL_CASE_INVALID', `${name}: invalid case.yml`);
        if (
            config.timeout_minutes !== undefined &&
            (typeof config.timeout_minutes !== 'number' ||
                !Number.isFinite(config.timeout_minutes) ||
                config.timeout_minutes <= 0)
        )
            this.fail('EVAL_CASE_INVALID', `${name}: timeout_minutes must be positive`);
        const local = await this.directory(join(directory, 'fixture'));
        let fixture: string | undefined;
        if (config.fixture !== undefined) {
            if (local)
                this.fail(
                    'EVAL_FIXTURE_CONFLICT',
                    `${name}: fixture/ and case.yml fixture are mutually exclusive`
                );
            if (
                typeof config.fixture !== 'string' ||
                !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(config.fixture)
            )
                this.fail('EVAL_CASE_INVALID', `${name}: invalid fixture name`);
            fixture = join(root, 'fixtures', config.fixture);
            if (!(await this.directory(fixture)))
                this.fail(
                    'EVAL_FIXTURE_UNKNOWN',
                    `${name}: unknown shared fixture ${config.fixture}`
                );
        } else if (local) fixture = join(directory, 'fixture');
        const reference = (await this.directory(join(directory, 'reference')))
            ? join(directory, 'reference')
            : undefined;
        const rubricPath = join(directory, 'judge.md');
        const rubric = (await this.file(rubricPath))
            ? this.rubric(await this.text(rubricPath), name)
            : undefined;
        const compare = this.image(config.compare);
        return {
            name,
            split,
            directory,
            prompt: await this.text(join(directory, 'prompt.md')),
            check,
            checkFiles,
            timeoutMinutes:
                typeof config.timeout_minutes === 'number'
                    ? config.timeout_minutes
                    : 10,
            ...(fixture ? { fixture } : {}),
            ...(reference ? { reference } : {}),
            ...(rubric ? { rubric } : {}),
            ...(compare ? { compare } : {}),
        };
    }

    private image(value: unknown): { image: string } | undefined {
        if (value === undefined) return undefined;
        if (!record(value) || Object.keys(value).some((key) => key !== 'image'))
            this.fail(
                'EVAL_PLAIN_IMAGE_UNSUPPORTED',
                'Custom plain images are not supported yet; compare must contain a platform base image.'
            );
        return { image: EvalPlainImage.validate(value.image) };
    }

    private compare(value: unknown): EvalDefinition['compare'] {
        if (value === undefined || value === false) return value;
        if (
            !record(value) ||
            Object.keys(value).some((key) => !['models', 'image'].includes(key))
        )
            this.fail('EVAL_CONFIG_INVALID', 'Invalid compare configuration');
        let models: string[] | undefined;
        if (value.models !== undefined) {
            if (
                !Array.isArray(value.models) ||
                !value.models.length ||
                value.models.some(
                    (model) =>
                        typeof model !== 'string' || !/^[^\s/]+\/[^\s]+$/.test(model)
                ) ||
                new Set(value.models).size !== value.models.length
            )
                this.fail(
                    'EVAL_CONFIG_INVALID',
                    'compare.models must be unique provider/model ids'
                );
            models = value.models;
        }
        return {
            ...(models ? { models } : {}),
            ...(value.image !== undefined
                ? { image: EvalPlainImage.validate(value.image) }
                : {}),
        };
    }

    private run(value: unknown): EvalDefinition['run'] {
        if (value === undefined) return undefined;
        if (
            !record(value) ||
            Object.keys(value).some(
                (key) =>
                    !['trials', 'parallel', 'max_cost', 'runtime', 'split'].includes(
                        key
                    )
            )
        )
            this.fail('EVAL_CONFIG_INVALID', 'Invalid run configuration');
        for (const key of ['trials', 'parallel']) {
            const number = value[key];
            if (
                number !== undefined &&
                (typeof number !== 'number' ||
                    !Number.isSafeInteger(number) ||
                    number < 1)
            )
                this.fail(
                    'EVAL_CONFIG_INVALID',
                    `run.${key} must be a positive integer`
                );
        }
        if (
            value.max_cost !== undefined &&
            (typeof value.max_cost !== 'number' ||
                !Number.isFinite(value.max_cost) ||
                value.max_cost < 0)
        )
            this.fail('EVAL_CONFIG_INVALID', 'run.max_cost must be nonnegative');
        if (
            value.runtime !== undefined &&
            value.runtime !== 'local' &&
            value.runtime !== 'docker'
        )
            this.fail(
                'EVAL_RUNTIME_UNSUPPORTED',
                'Evals run locally or in Docker, never in E2B or Daytona. Declare a local or docker runtime, select one with --runtime, or use --cloud to run on workbenches.dev.'
            );
        if (
            value.split !== undefined &&
            value.split !== 'train' &&
            value.split !== 'holdout' &&
            value.split !== 'all'
        )
            this.fail('EVAL_CONFIG_INVALID', 'Invalid run.split');
        return {
            ...(typeof value.trials === 'number' ? { trials: value.trials } : {}),
            ...(typeof value.parallel === 'number' ? { parallel: value.parallel } : {}),
            ...(typeof value.max_cost === 'number' ? { max_cost: value.max_cost } : {}),
            ...(value.runtime === 'local' || value.runtime === 'docker'
                ? { runtime: value.runtime }
                : {}),
            ...(value.split === 'all' ||
            value.split === 'train' ||
            value.split === 'holdout'
                ? { split: value.split }
                : {}),
        };
    }

    private rubric(text: string, name: string): EvalRubric {
        const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
        if (!match)
            this.fail(
                'EVAL_JUDGE_INVALID',
                `${name}: judge.md requires YAML frontmatter`
            );
        let value: unknown;
        try {
            value = this.parseYaml(match[1] ?? '');
        } catch {
            this.fail('EVAL_JUDGE_INVALID', `${name}: invalid judge frontmatter`);
        }
        if (
            !record(value) ||
            Object.keys(value).some((key) => key !== 'criteria') ||
            !Array.isArray(value.criteria) ||
            value.criteria.length === 0 ||
            !(match[2] ?? '').trim()
        )
            this.fail(
                'EVAL_JUDGE_INVALID',
                `${name}: criteria and rubric body are required`
            );
        const criteria: EvalRubric['criteria'] = [];
        const ids = new Set<string>();
        for (const criterion of value.criteria) {
            if (
                !record(criterion) ||
                Object.keys(criterion).some(
                    (key) => !['id', 'weight', 'description'].includes(key)
                ) ||
                typeof criterion.id !== 'string' ||
                !criterion.id.trim() ||
                ids.has(criterion.id) ||
                typeof criterion.weight !== 'number' ||
                !Number.isFinite(criterion.weight) ||
                criterion.weight <= 0 ||
                typeof criterion.description !== 'string' ||
                !criterion.description.trim()
            )
                this.fail(
                    'EVAL_JUDGE_INVALID',
                    `${name}: invalid or duplicate criterion`
                );
            ids.add(criterion.id);
            criteria.push({
                id: criterion.id,
                weight: criterion.weight,
                description: criterion.description,
            });
        }
        return { criteria, body: match[2] ?? '' };
    }

    private async yaml(path: string): Promise<unknown> {
        try {
            return this.parseYaml(await this.text(path));
        } catch {
            return this.fail('EVAL_YAML_INVALID', `Invalid YAML: ${path}`);
        }
    }

    private async file(path: string) {
        const details = await this.files.stat(path).catch(() => undefined);
        if (details?.kind === 'symlink')
            this.fail(
                'EVAL_PATH_INVALID',
                `Eval metadata must not be a symlink: ${path}`
            );
        return details?.kind === 'file' ? details : undefined;
    }

    private async directory(path: string): Promise<boolean> {
        const details = await this.files.stat(path).catch(() => undefined);
        if (details?.kind === 'symlink')
            this.fail(
                'EVAL_PATH_INVALID',
                `Eval directories must not be symlinks: ${path}`
            );
        return details?.kind === 'directory';
    }

    private async text(path: string): Promise<string> {
        return new TextDecoder().decode(await this.files.read(path));
    }

    private fail(code: string, message: string): never {
        throw new WorkbenchError(code, message);
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
