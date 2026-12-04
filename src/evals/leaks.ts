import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { WorkspaceProtection } from '../runtimes/staging/protection.js';
import type { EvalDefinition } from './contracts.js';
import { WorkbenchError } from './error.js';

export class EvalLeakLint {
    constructor(private readonly packageDirectory: string) {}

    async check(definition: EvalDefinition): Promise<void> {
        const sentences = definition.cases.flatMap((entry) =>
            entry.prompt
                .replace(/\s+/g, ' ')
                .split(/[.!?](?:\s|$)/)
                .map((sentence) => sentence.trim().replace(/\s+/g, ' '))
                .filter((sentence) => sentence.split(' ').length >= 8)
        );
        const names = definition.cases
            .filter((entry) => entry.split === 'holdout')
            .map((entry) => entry.name);
        await this.walk(this.packageDirectory, [...sentences, ...names]);
    }

    private async walk(directory: string, needles: string[]): Promise<void> {
        for (const name of await readdir(directory)) {
            if (directory === this.packageDirectory && name === 'evals') continue;
            const path = join(directory, name);
            const relativePath = relative(this.packageDirectory, path);
            const details = await lstat(path);
            if (details.isSymbolicLink())
                throw new WorkbenchError(
                    'EVAL_LEAK_UNSAFE',
                    `Cannot lint symlink: ${relativePath}`
                );
            if (new WorkspaceProtection().protectedWorkspacePath(relativePath))
                throw new WorkbenchError(
                    'EVAL_LEAK_UNSAFE',
                    `Cannot lint protected package path: ${relativePath}`
                );
            if (details.isDirectory()) await this.walk(path, needles);
            else if (details.isFile()) {
                const text = (await readFile(path, 'utf8')).replace(/\s+/g, ' ');
                if (needles.some((needle) => text.includes(needle)))
                    throw new WorkbenchError(
                        'EVAL_LEAK_DETECTED',
                        `Case material appears outside evals/: ${relativePath}`
                    );
            }
        }
    }
}
