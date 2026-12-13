import { join } from '../../../runners/files/paths.js';
import type { EvalFiles } from '../files.js';
import { EvalV2Cases } from './cases.js';
import type { EvalV2Definition, EvalV2Runners } from './contracts.js';
import { EvalV2Input } from './input.js';
import { EvalV2Setups } from './setups.js';

/** Reads spec 2 without resolving references or preparing attempts. */
export class EvalV2Format {
    constructor(
        private readonly files: EvalFiles,
        private readonly parseYaml: (text: string) => unknown,
        private readonly runners: EvalV2Runners
    ) {}

    async load(packageDirectory: string): Promise<EvalV2Definition> {
        const root = join(packageDirectory);
        const input = new EvalV2Input(this.files, root, this.parseYaml);
        const directory = join(root, 'evals');
        await input.tree(directory);
        const file = join(directory, 'eval.yml');
        const value = input.mapping(await input.yaml(file), file, '$', [
            'spec',
            'setups',
            'baseline',
            'trials',
            'parallel',
            'max_cost',
            'judge',
        ]);
        if (value.spec !== 2)
            input.fail(file, 'spec', 'use spec: 2', 'EVAL_VERSION_UNSUPPORTED');
        for (const name of ['train', 'holdout', 'check-files'])
            if (await input.stat(join(directory, name)))
                input.fail(
                    `evals/${name}`,
                    name,
                    name === 'check-files'
                        ? 'move hidden check files into the case folder or shared/'
                        : 'move cases into cases/',
                    'EVAL_PATH_INVALID'
                );
        for (const name of ['cases', 'fixtures', 'shared', 'variants', 'candidates']) {
            const path = join(directory, name);
            const details = await input.stat(path);
            if (details && details.kind !== 'directory')
                input.fail(path, name, 'use a folder', 'EVAL_PATH_INVALID');
        }
        const setups = await new EvalV2Setups(input, directory, this.runners).read(
            value.setups,
            file
        );
        let baseline: string | undefined;
        if (value.baseline !== undefined) {
            baseline = input.name(value.baseline, file, 'baseline');
            if (!setups || !Object.hasOwn(setups, baseline))
                input.fail(file, 'baseline', 'name a setup declared in setups');
        }
        const trials = this.positive(value.trials, 3, input, file, 'trials');
        const parallel = this.positive(value.parallel, 1, input, file, 'parallel');
        const max_cost = value.max_cost;
        if (
            max_cost !== undefined &&
            (typeof max_cost !== 'number' || !Number.isFinite(max_cost) || max_cost < 0)
        )
            input.fail(file, 'max_cost', 'use a finite nonnegative number');
        let judge: EvalV2Definition['judge'];
        if (value.judge !== undefined) {
            const config = input.mapping(value.judge, file, 'judge', [
                'model',
                'runner',
                'image',
            ]);
            if (
                config.runner !== undefined &&
                (typeof config.runner !== 'string' || !this.runners.find(config.runner))
            )
                input.fail(file, 'judge.runner', 'name an installed runner');
            if (
                config.image !== undefined &&
                (typeof config.image !== 'string' ||
                    !config.image.trim() ||
                    /\s/.test(config.image))
            )
                input.fail(file, 'judge.image', 'use a Workbench image reference');
            judge = {
                model: input.model(config.model, file, 'judge.model'),
                ...(typeof config.runner === 'string' ? { runner: config.runner } : {}),
                ...(typeof config.image === 'string' ? { image: config.image } : {}),
            };
        }
        const cases = await new EvalV2Cases(input, directory).load();
        for (const entry of cases) {
            const lists =
                'steps' in entry
                    ? entry.steps.map((step) => step.checks)
                    : [entry.checks];
            if (
                !judge &&
                lists.some((checks) => checks.some((check) => 'judge' in check))
            )
                input.fail(
                    join(entry.directory, 'case.yml'),
                    'checks.judge',
                    'add judge.model to evals/eval.yml',
                    'EVAL_JUDGE_MODEL_MISSING'
                );
        }
        return {
            spec: 2,
            directory,
            trials,
            parallel,
            cases,
            ...(setups ? { setups } : {}),
            ...(baseline ? { baseline } : {}),
            ...(typeof max_cost === 'number' ? { max_cost } : {}),
            ...(judge ? { judge } : {}),
        };
    }

    private positive(
        value: unknown,
        fallback: number,
        input: EvalV2Input,
        file: string,
        key: string
    ): number {
        if (value === undefined) return fallback;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
            input.fail(file, key, 'use a positive integer');
        return value;
    }
}
