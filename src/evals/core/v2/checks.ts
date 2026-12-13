import type { EvalV2Check } from './contracts.js';
import type { EvalV2Input } from './input.js';

export class EvalV2Checks {
    constructor(private readonly input: EvalV2Input) {}

    read(value: unknown, file: string, key: string): EvalV2Check[] {
        if (!Array.isArray(value) || !value.length)
            this.input.fail(file, key, 'provide at least one required check');
        const ids = new Set<string>();
        const checks = value.map((entry, index): EvalV2Check => {
            const field = `${key}[${index}]`;
            const check = this.input.mapping(entry, file, field, [
                'id',
                'run',
                'judge',
                'optional',
            ]);
            if ((check.run === undefined) === (check.judge === undefined))
                this.input.fail(file, field, 'provide exactly one of run or judge');
            const id =
                check.id === undefined
                    ? undefined
                    : this.input.name(check.id, file, `${field}.id`);
            if (id && ids.has(id))
                this.input.fail(file, `${field}.id`, 'use a unique check id');
            if (id) ids.add(id);
            if (check.optional !== undefined && typeof check.optional !== 'boolean')
                this.input.fail(file, `${field}.optional`, 'use true or false');
            const optional = check.optional === true;
            if (check.judge !== undefined) {
                if (!id)
                    this.input.fail(file, `${field}.id`, 'give this judge check an id');
                return {
                    id,
                    judge: this.input.text(check.judge, file, `${field}.judge`),
                    optional,
                };
            }
            if (!id && check.optional !== undefined)
                this.input.fail(
                    file,
                    `${field}.optional`,
                    'remove optional; the script marks its own checks'
                );
            return {
                ...(id ? { id } : {}),
                run: this.input.text(check.run, file, `${field}.run`),
                optional,
            };
        });
        if (!checks.some((check) => !check.optional))
            this.input.fail(file, key, 'include at least one required check');
        return checks;
    }
}
