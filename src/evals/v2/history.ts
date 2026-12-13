import { lstat, mkdir, readdir, readFile, rmdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { WorkbenchError } from '../core/error.js';
import { EvalV2Result } from '../core/v2/result.js';
import type { EvalV2ResultDocument } from '../core/v2/resulttypes.js';
import { EvalFolder } from '../folder.js';
import { EvalRender, type EvalReportDocument } from '../render.js';
import { EvalV2Archive } from './archive.js';
import { EvalV2Report } from './report.js';

/** Owns stored eval discovery, read-only inspection, restoration and removal. */
export class EvalV2History {
    constructor(private readonly home: string) {}

    /**
     * Every saved eval, newest first. One without a result is a calibration, or
     * an eval that stopped before its first attempt: it can only be removed.
     */
    async list(): Promise<
        { id: string; bytes: number; modified: number; result: boolean }[]
    > {
        const names = await readdir(join(this.home, 'evals')).catch(
            (error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return [];
            }
        );
        const rows = [];
        for (const id of names) {
            if (!/^eval_[a-f0-9-]+$/.test(id)) continue;
            const path = this.path(id);
            const details = await lstat(path);
            if (!details.isDirectory() || details.isSymbolicLink()) continue;
            const result = await stat(join(path, 'result.json')).catch(() => undefined);
            rows.push({
                id,
                bytes: await this.size(path),
                modified: (result ?? details).mtimeMs,
                result: Boolean(result),
            });
        }
        return rows.sort((left, right) => right.modified - left.modified);
    }

    async read(id?: string): Promise<EvalV2ResultDocument | EvalReportDocument> {
        const selected = id ?? (await this.list()).find(({ result }) => result)?.id;
        if (!selected)
            throw new WorkbenchError('EVAL_NOT_FOUND', 'No saved evaluations');
        const text = await readFile(
            join(this.path(selected), 'result.json'),
            'utf8'
        ).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            throw new WorkbenchError(
                'EVAL_NOT_FOUND',
                `Evaluation ${selected} has no saved result`
            );
        });
        const value: unknown = JSON.parse(text);
        if (this.legacy(value)) return value;
        return EvalV2Result.parse(text);
    }

    report(
        document: EvalV2ResultDocument | EvalReportDocument,
        filters: { case?: string; setup?: string; failures?: boolean } = {}
    ): string {
        if ('spec' in document) {
            const report = new EvalV2Report(document);
            if (filters.failures) return report.failures(filters);
            return filters.case || filters.setup
                ? report.details(filters)
                : report.text();
        }
        if (filters.failures) return new EvalRender(document).failures(filters);
        const text = new EvalRender(document).text();
        if (!filters.case && !filters.setup)
            return `${text}\nSpec 1 did not keep finished-work archives or full replies.`;
        return `${text}\n${JSON.stringify(
            document.trials?.filter(
                (row) =>
                    (!filters.case || row.case === filters.case) &&
                    (!filters.setup || row.arm === filters.setup)
            ),
            null,
            2
        )}\nSpec 1 did not keep finished-work archives, full replies or judge evidence.`;
    }

    async open(
        id: string,
        options: { case?: string; setup?: string; trial?: number; to?: string }
    ): Promise<{ path: string; omitted: string[] }> {
        const document = await this.read(id);
        if (!('spec' in document))
            throw new WorkbenchError(
                'EVAL_WORK_UNAVAILABLE',
                'Spec 1 did not keep finished-work archives; use show for saved answers and transcripts.'
            );
        const entry =
            options.case ??
            (document.cases.length === 1 ? document.cases[0]?.name : undefined);
        const setup =
            options.setup ??
            (document.setups.length === 1 ? document.setups[0]?.name : undefined);
        if (!entry || !setup)
            throw new WorkbenchError(
                'EVAL_OPTIONS_INVALID',
                'Select --case and --setup when more than one exists'
            );
        const attempt = document.attempts
            .filter(
                (row) =>
                    row.case === entry &&
                    row.setup === setup &&
                    (options.trial === undefined || row.number === options.trial)
            )
            .sort((left, right) => left.number - right.number)[0];
        if (!attempt)
            throw new WorkbenchError('EVAL_ATTEMPT_NOT_FOUND', 'No matching attempt');
        const work = attempt.steps.findLast((step) => step.work !== null)?.work;
        if (!work)
            throw new WorkbenchError(
                'EVAL_WORK_UNAVAILABLE',
                'This attempt has no retained finished work'
            );
        const archive = join(this.path(id), work.key);
        if (!(await stat(archive).catch(() => undefined))?.isFile())
            throw new WorkbenchError(
                'EVAL_WORK_UNAVAILABLE',
                'The finished-work archive is missing'
            );
        const target = resolve(
            options.to ?? `${id}-${entry}-${setup}-${attempt.number}`
        );
        const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        });
        if (existing) {
            if (
                !existing.isDirectory() ||
                existing.isSymbolicLink() ||
                (await readdir(target)).length
            )
                throw new WorkbenchError(
                    'EVAL_TARGET_NOT_EMPTY',
                    'The target must be a new or empty folder'
                );
            await rmdir(target);
        }
        await mkdir(resolve(target, '..'), { recursive: true, mode: 0o700 });
        await new EvalV2Archive(this.path(id)).unpack(archive, target);
        return { path: target, omitted: work.omitted };
    }

    async remove(id: string): Promise<void> {
        const path = this.path(id);
        await new EvalFolder(path).remove();
    }

    private path(id: string): string {
        if (!/^eval_[a-f0-9-]+$/.test(id))
            throw new WorkbenchError('EVAL_ID_INVALID', 'Invalid eval id');
        return join(this.home, 'evals', id);
    }

    private async size(path: string): Promise<number> {
        const details = await lstat(path);
        if (!details.isDirectory() || details.isSymbolicLink()) return details.size;
        let bytes = 0;
        for (const name of await readdir(path))
            bytes += await this.size(join(path, name));
        return bytes;
    }

    private legacy(value: unknown): value is EvalReportDocument {
        return (
            typeof value === 'object' &&
            value !== null &&
            'id' in value &&
            typeof value.id === 'string' &&
            'pin' in value &&
            typeof value.pin === 'object' &&
            value.pin !== null &&
            'spec' in value.pin &&
            value.pin.spec === 1
        );
    }
}
