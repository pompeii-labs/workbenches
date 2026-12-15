import { lstat, mkdir, mkdtemp, open, readdir, rename, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { EvalFolder } from '../evals/folder.js';
import { EvalV2Archive } from '../evals/v2/archive.js';
import { RegistryClient } from '../registry/client.js';
import type { CloudClient } from './client.js';
import { CloudEvalAttempts } from './evalattempts.js';
import { CloudEvalPlanning } from './evalplan.js';
import type { CloudEvals } from './evals.js';

/** Downloads a selected finished attempt without persisting cloud history. */
export class CloudEvalFiles {
    constructor(
        private readonly client: Pick<CloudClient, 'request'>,
        private readonly evals: CloudEvals
    ) {}

    async open(
        id: string,
        options: { case?: string; setup?: string; trial?: number; to?: string }
    ): Promise<{ path: string; omitted: string[] }> {
        const evaluation = await this.evals.read(id);
        const entry =
            options.case ??
            (evaluation.plan.cases.length === 1
                ? evaluation.plan.cases[0]?.name
                : undefined);
        const setup =
            options.setup ??
            (evaluation.plan.setups.length === 1
                ? evaluation.plan.setups[0]?.name
                : undefined);
        if (!entry || !setup)
            throw new Error('Select --case and --setup when more than one exists');
        const matches = (
            await new CloudEvalAttempts(this.client, this.evals).list(id)
        ).filter(
            (row) =>
                row.case === entry &&
                row.setup === setup &&
                (options.trial === undefined || row.trial === options.trial)
        );
        const trial = options.trial ?? Math.min(...matches.map((row) => row.trial));
        const selected = matches.filter((row) => row.trial === trial);
        if (!selected.length) throw new Error('No matching attempt');
        if (selected.length !== 1)
            throw new Error(
                'More than one matching attempt; select a unique --case, --setup and --trial'
            );
        const attempt = selected[0];
        if (
            !attempt ||
            !['graded', 'ungraded', 'broken'].includes(attempt.status) ||
            !attempt.files.includes('work')
        )
            throw new Error('This attempt has no retained finished work');
        const target = resolve(
            options.to ?? `${id}-${entry}-${setup}-${attempt.trial}`
        );
        const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        });
        if (
            existing &&
            (!existing.isDirectory() ||
                existing.isSymbolicLink() ||
                (await readdir(target)).length)
        )
            throw new Error('The target must be a new or empty folder');
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const temporary = await mkdtemp(join(dirname(target), '.workbench-eval-'));
        try {
            const value = await this.client.request(
                `${this.evals.path(id)}/attempts/${attempt.id}/files/work`
            );
            if (!RegistryClient.isRecord(value) || typeof value.url !== 'string')
                throw new Error('The cloud API returned a malformed eval file link');
            let url: URL;
            try {
                url = new URL(value.url);
            } catch {
                throw new Error('The cloud API returned an invalid eval file link');
            }
            if (
                !['https:', 'http:'].includes(url.protocol) ||
                url.username ||
                url.password
            )
                throw new Error('The cloud API returned an invalid eval file link');
            const archive = join(temporary, 'work.gz');
            try {
                const response = await fetch(url, {
                    signal: AbortSignal.timeout(10 * 60_000),
                    redirect: 'error',
                });
                if (!response.ok || !response.body) throw new Error('Download failed');
                const writer = await open(archive, 'wx', 0o600);
                let bytes = 0;
                try {
                    for await (const chunk of response.body) {
                        bytes += chunk.byteLength;
                        if (bytes > 1024 ** 3) throw new Error('Archive is too large');
                        await writer.writeFile(chunk);
                    }
                } finally {
                    await writer.close();
                }
            } catch {
                throw new Error(
                    'Could not download finished eval work; no files were restored'
                );
            }
            const restored = join(temporary, 'restored');
            let left: string[];
            try {
                left = await new EvalV2Archive(temporary).unpack(archive, restored);
            } catch (error) {
                throw new Error(
                    CloudEvalPlanning.clean(
                        error instanceof Error
                            ? error.message
                            : 'Could not restore finished eval work'
                    )
                );
            }
            if (existing) await rmdir(target);
            await rename(restored, target);
            return {
                path: target,
                omitted: [...(attempt.steps.at(-1)?.omitted ?? []), ...left],
            };
        } finally {
            await new EvalFolder(temporary).remove();
        }
    }
}
