import { join } from '../../runners/files/paths.js';
import { WorkspaceProtection } from '../../runtimes/staging/protection.js';
import { PackagePartition } from '../../workbench/packagepartition.js';
import type { EvalDefinition } from './contracts.js';
import { WorkbenchError } from './error.js';
import type { EvalFiles } from './files.js';
import type { EvalPackageSource } from './package.js';

export class EvalLeakLint {
    static checkPackage(source: EvalPackageSource, prompts: string[]): void {
        const sentences = EvalLeakLint.sentences(prompts);
        const manifest = source.manifest;
        const roots = [
            manifest.instructions,
            ...manifest.skills,
            ...(manifest.runner_config ? [manifest.runner_config] : []),
        ].map((path) => join(path));
        for (const [path, bytes] of source.files) {
            if (PackagePartition.isEval(path))
                throw new WorkbenchError(
                    'EVAL_LEAK_DETECTED',
                    `Eval path appears in the built package: ${path}`
                );
            if (!roots.some((root) => path === root || path.startsWith(`${root}/`)))
                continue;
            const text = new TextDecoder().decode(bytes).replace(/\s+/g, ' ');
            if (sentences.some((sentence) => text.includes(sentence)))
                throw new WorkbenchError(
                    'EVAL_LEAK_DETECTED',
                    `Case material appears outside evals/: ${path}`
                );
        }
    }

    constructor(
        private readonly files: EvalFiles,
        private readonly packageDirectory: string
    ) {}

    async check(definition: EvalDefinition): Promise<void> {
        const sentences = EvalLeakLint.sentences(
            definition.cases.map((entry) => entry.prompt)
        );
        const names = definition.cases
            .filter((entry) => entry.split === 'holdout')
            .map((entry) => entry.name);
        await this.walk('', [...sentences, ...names]);
    }

    /** Short sentences are too common to prove that a prompt was copied. */
    private static sentences(prompts: string[]): string[] {
        return prompts.flatMap((prompt) =>
            prompt
                .replace(/\s+/g, ' ')
                .split(/[.!?](?:\s|$)/)
                .map((sentence) => sentence.trim())
                .filter((sentence) => sentence.split(' ').length >= 8)
        );
    }

    private async walk(directory: string, needles: string[]): Promise<void> {
        for (const name of await this.files.list(
            join(this.packageDirectory, directory)
        )) {
            if (!directory && name === 'evals') continue;
            const relativePath = join(directory, name);
            const path = join(this.packageDirectory, relativePath);
            const details = await this.files.stat(path);
            if (details?.kind === 'symlink')
                throw new WorkbenchError(
                    'EVAL_LEAK_UNSAFE',
                    `Cannot lint symlink: ${relativePath}`
                );
            if (new WorkspaceProtection().protectedWorkspacePath(relativePath))
                throw new WorkbenchError(
                    'EVAL_LEAK_UNSAFE',
                    `Cannot lint protected package path: ${relativePath}`
                );
            if (details?.kind === 'directory') await this.walk(relativePath, needles);
            else if (details?.kind === 'file') {
                const text = new TextDecoder()
                    .decode(await this.files.read(path))
                    .replace(/\s+/g, ' ');
                if (needles.some((needle) => text.includes(needle)))
                    throw new WorkbenchError(
                        'EVAL_LEAK_DETECTED',
                        `Case material appears outside evals/: ${relativePath}`
                    );
            }
        }
    }
}
