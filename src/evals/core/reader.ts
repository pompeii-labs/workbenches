import { join } from '../../runners/files/paths.js';
import { WorkbenchError } from './error.js';
import type { EvalFiles } from './files.js';
import { EvalFormat } from './format.js';
import type { EvalV2Runners } from './v2/contracts.js';
import { EvalV2Format } from './v2/format.js';

/** The single version selection boundary for package validation and loading. */
export class EvalReader {
    constructor(
        private readonly files: EvalFiles,
        private readonly parseYaml: (text: string) => unknown,
        private readonly runners: EvalV2Runners
    ) {}

    async load(directory: string) {
        const evals = join(directory, 'evals');
        const folder = await this.files.stat(evals).catch(() => undefined);
        const path = join(evals, 'eval.yml');
        const details =
            folder?.kind === 'directory'
                ? await this.files.stat(path).catch(() => undefined)
                : undefined;
        if (details?.kind === 'file') {
            let value: unknown;
            try {
                value = this.parseYaml(
                    new TextDecoder().decode(await this.files.read(path))
                );
            } catch {
                // The released reader owns its existing YAML diagnostics.
            }
            if (typeof value === 'object' && value !== null && 'spec' in value) {
                if (value.spec === 2)
                    return new EvalV2Format(
                        this.files,
                        this.parseYaml,
                        this.runners
                    ).load(directory);
                if (typeof value.spec === 'number' && value.spec !== 1)
                    throw new WorkbenchError(
                        'EVAL_VERSION_UNSUPPORTED',
                        `evals/eval.yml: spec: ${value.spec} is not supported by this engine; upgrade wb`
                    );
            }
        }
        return new EvalFormat(this.files, this.parseYaml).load(directory);
    }
}
