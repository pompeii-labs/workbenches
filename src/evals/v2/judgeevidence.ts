import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OutcomeStore } from '../../outcomes/store.js';
import type { PreparedRuntime } from '../../runtimes/contracts.js';
import { TransferRules } from '../../runtimes/staging/rules.js';
import { EvalV2Staging } from './staging.js';

/** Bounded evidence never changes the validity of a judge's answers. */
export class EvalV2JudgeEvidence {
    private files = 0;
    private bytes = 0;

    constructor(private readonly directory: string) {}

    async capture(runtime: PreparedRuntime): Promise<string[]> {
        const notes: string[] = [];
        const staging = new EvalV2Staging();
        const store = new OutcomeStore(await staging.directory());
        try {
            if (!runtime.collectOutput)
                return ['Judge evidence unavailable: runtime cannot collect output.'];
            const output = await runtime.collectOutput(store);
            if (!output)
                return ['Judge evidence unavailable: runtime returned no output.'];
            notes.push(...(output.warnings ?? []).map((warning) => warning.message));
            const session = crypto.randomUUID();
            for (const artifact of output.artifacts) {
                if (!artifact.path) {
                    notes.push('Dropped evidence without a relative path.');
                    continue;
                }
                new TransferRules('Judge evidence').validateRelativePath(artifact.path);
                if (
                    this.files >= 20 ||
                    this.bytes + artifact.content.size_bytes > 20 * 1024 * 1024
                ) {
                    notes.push(
                        `Dropped evidence ${artifact.path}: limit is 20 files and 20 MiB.`
                    );
                    continue;
                }
                const path = join(this.directory, session, artifact.path);
                await mkdir(dirname(path), { recursive: true, mode: 0o700 });
                await copyFile(await store.blob(artifact.content), path);
                this.files++;
                this.bytes += artifact.content.size_bytes;
            }
        } catch (error) {
            notes.push(
                `Judge evidence unavailable: ${error instanceof Error ? error.message : String(error)}`
            );
        } finally {
            try {
                await store.close();
            } finally {
                await staging.cleanup();
            }
        }
        return notes;
    }
}
