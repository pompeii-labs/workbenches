import { join } from '../../runners/files/paths.js';
import { PackagePartition } from '../../workbench/packagepartition.js';
import { WorkbenchError } from './error.js';
import type { EvalPackageSource } from './package.js';

/** Refuses a built package that carries eval paths or copied case prompts. */
// biome-ignore lint/complexity/noStaticOnlyClass: a stateless check over package bytes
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
}
