import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { EvalTrial } from '../evals/core/result.js';
import type { WorkbenchEvent } from '../runs/events.js';
import { createEventRenderer } from './events.js';

/** Persists each trial attempt using the same human renderer as wb run. */
export class EvalTranscripts {
    private readonly attempts = new Map<string, number>();

    constructor(private readonly resultDirectory: string) {}

    async write(trial: EvalTrial, events: WorkbenchEvent[]): Promise<void> {
        const arm =
            trial.arm === 'workbench'
                ? 'workbench'
                : `plain-${trial.model.replaceAll('/', '__').replace(/[^A-Za-z0-9._-]/g, '-')}`;
        const base = `transcripts/${trial.case}/${arm}-${trial.trial}`;
        const attempt = this.attempts.get(base) ?? 0;
        this.attempts.set(base, attempt + 1);
        if (!events.length) return;
        const path = `${base}${attempt ? `-retry-${attempt}` : ''}.txt`;
        const chunks: string[] = [];
        const renderer = createEventRenderer({
            mode: 'human',
            color: false,
            columns: 80,
            stdout: (text) => chunks.push(text),
            stderr: (text) => chunks.push(text),
        });
        for (const event of events) renderer.render(event);
        renderer.finish();
        const target = join(this.resultDirectory, path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, chunks.join(''), { mode: 0o600, flag: 'wx' });
        trial.transcript = path;
    }
}
