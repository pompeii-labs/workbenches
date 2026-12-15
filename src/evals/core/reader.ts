import { join } from '../../runners/files/paths.js';
import { WorkbenchError } from './error.js';
import type { EvalFiles } from './files.js';
import type { EvalV2Runners } from './v2/contracts.js';
import { EvalV2Format } from './v2/format.js';

/** Loads a package's evals, refusing formats this engine no longer reads. */
export class EvalReader {
    constructor(
        private readonly files: EvalFiles,
        private readonly parseYaml: (text: string) => unknown,
        private readonly runners: EvalV2Runners
    ) {}

    async load(directory: string) {
        const spec = await this.spec(directory);
        if (spec === 'none') return undefined;
        if (spec === 1)
            throw new WorkbenchError(
                'EVAL_VERSION_UNSUPPORTED',
                'evals/eval.yml uses spec: 1, which was removed in 1.13.0. EVALS.md shows the spec: 2 format.'
            );
        return new EvalV2Format(this.files, this.parseYaml, this.runners).load(
            directory
        );
    }

    /**
     * Checks the evals a package carries while loading it. A retired spec 1 eval
     * leaves the package runnable; only `wb eval` refuses it.
     */
    async check(directory: string): Promise<void> {
        if ((await this.spec(directory)) !== 1) await this.load(directory);
    }

    private async spec(directory: string): Promise<'none' | 1 | 2> {
        const evals = join(directory, 'evals');
        const folder = await this.files.stat(evals).catch(() => undefined);
        if (!folder) return 'none';
        // The format reader refuses a linked or non-folder evals/ by path.
        if (folder.kind !== 'directory') return 2;
        const path = join(evals, 'eval.yml');
        const details = await this.files.stat(path).catch(() => undefined);
        if (details?.kind !== 'file') return 2;
        let value: unknown;
        try {
            value = this.parseYaml(
                new TextDecoder().decode(await this.files.read(path))
            );
        } catch {
            // The format reader reports YAML errors with their location.
            return 2;
        }
        if (typeof value !== 'object' || value === null || !('spec' in value)) return 2;
        if (value.spec === 1 || value.spec === 2) return value.spec;
        throw new WorkbenchError(
            'EVAL_VERSION_UNSUPPORTED',
            `evals/eval.yml: spec: ${JSON.stringify(value.spec)} is not supported by this engine; use spec: 2 or upgrade wb`
        );
    }
}
