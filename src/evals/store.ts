import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkbenchError } from './core/error.js';

export class EvalStore {
    constructor(private readonly home: string) {}

    createId(): string {
        return `eval_${crypto.randomUUID()}`;
    }

    async write(id: string, result: unknown): Promise<void> {
        if (!/^eval_[a-f0-9-]+$/.test(id))
            throw new WorkbenchError('EVAL_ID_INVALID', 'Invalid eval id');
        const directory = join(this.home, 'evals', id);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = join(directory, 'result.json.tmp');
        await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, {
            mode: 0o600,
        });
        await rename(temporary, join(directory, 'result.json'));
    }
}
