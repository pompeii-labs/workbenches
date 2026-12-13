import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OutcomeStore } from '../../outcomes/store.js';
import type { PreparedRuntime } from '../../runtimes/contracts.js';
import { TransferRules } from '../../runtimes/staging/rules.js';
import { WorkbenchError } from '../core/error.js';

/** Captures the normal run outbox with normal admission limits, never as an empty fallback. */
export class EvalV2Output {
    constructor(private readonly home: string) {}

    async capture(runtime: PreparedRuntime, directory: string): Promise<void> {
        const store = new OutcomeStore(this.home);
        let failed = false;
        try {
            if (!runtime.collectOutput)
                throw new Error('Runtime cannot read the attempt outbox');
            const output = await runtime.collectOutput(store);
            if (!output) throw new Error('Runtime returned no attempt outbox');
            if (output.warnings?.length)
                throw new Error(
                    output.warnings.map((warning) => warning.message).join('; ')
                );
            for (const artifact of output.artifacts) {
                if (!artifact.path)
                    throw new Error(`Outbox artifact has no path: ${artifact.id}`);
                new TransferRules('Eval output').validateRelativePath(artifact.path);
                const path = join(directory, artifact.path);
                await mkdir(dirname(path), { recursive: true });
                await copyFile(await store.blob(artifact.content), path);
            }
        } catch (error) {
            failed = true;
            throw new WorkbenchError(
                'EVAL_OUTPUT_FAILED',
                `Attempt outbox: ${error instanceof Error ? error.message : String(error)}`
            );
        } finally {
            await store.close().catch((error: unknown) => {
                if (!failed) throw error;
            });
        }
    }
}
