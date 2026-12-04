import type { EvalFiles } from './files.js';
import { EvalFormat } from './format.js';
import { EvalLeakLint } from './leaks.js';

/** Loads and validates all author-controlled evaluation inputs. */
export class EvalSet {
    constructor(
        private readonly files: EvalFiles,
        private readonly parseYaml: (text: string) => unknown
    ) {}

    async load(directory: string) {
        const definition = await new EvalFormat(this.files, this.parseYaml).load(
            directory
        );
        if (!definition) return undefined;
        await new EvalLeakLint(this.files, directory).check(definition);
        return definition;
    }
}
