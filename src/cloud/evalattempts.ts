import type { EvalV2ReportAttempt } from '../evals/v2/report.js';
import { RegistryClient } from '../registry/client.js';
import type { CloudClient } from './client.js';
import type { CloudEvals } from './evals.js';
import { CloudEvalShape } from './evalshape.js';

export interface CloudEvalAttempt {
    id: string;
    case: string;
    setup: string;
    trial: number;
    status: string;
    retry_of: string | null;
    reason: string | null;
    files: string[];
    steps: EvalV2ReportAttempt['steps'];
}

/** Owns paginated attempt inspection, shared by show and finished-work restoration. */
export class CloudEvalAttempts {
    constructor(
        private readonly client: Pick<CloudClient, 'request'>,
        private readonly evals: CloudEvals
    ) {}

    /** A retry stands in for the attempt it replaces, as it does in the result. */
    async list(id: string): Promise<CloudEvalAttempt[]> {
        const attempts: CloudEvalAttempt[] = [];
        const cursors = new Set<string>();
        let cursor: string | null = null;
        do {
            const query = new URLSearchParams({ limit: '100' });
            if (cursor) query.set('cursor', cursor);
            const value = await this.client.request(
                `${this.evals.path(id)}/attempts?${query}`
            );
            if (
                !RegistryClient.isRecord(value) ||
                !Array.isArray(value.attempts) ||
                (value.next !== null && typeof value.next !== 'string')
            )
                throw new Error(
                    'The cloud API returned a malformed eval attempts page'
                );
            for (const row of value.attempts) attempts.push(this.parse(row));
            cursor = value.next;
            if (cursor && cursors.has(cursor))
                throw new Error('The cloud API repeated an eval attempts cursor');
            if (cursor) cursors.add(cursor);
        } while (cursor);
        const replaced = new Set(attempts.map(({ retry_of }) => retry_of));
        const place = (row: CloudEvalAttempt) => `${row.case}/${row.setup}`;
        return attempts
            .filter(({ id }) => !replaced.has(id))
            .sort(
                (left, right) =>
                    place(left).localeCompare(place(right)) || left.trial - right.trial
            );
    }

    private parse(value: unknown): CloudEvalAttempt {
        const identifier = (entry: unknown) =>
            typeof entry === 'string' &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry);
        const name = (entry: unknown) =>
            typeof entry === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(entry);
        if (
            !RegistryClient.isRecord(value) ||
            typeof value.id !== 'string' ||
            !identifier(value.id) ||
            typeof value.case !== 'string' ||
            !name(value.case) ||
            typeof value.setup !== 'string' ||
            !name(value.setup) ||
            typeof value.trial !== 'number' ||
            !Number.isSafeInteger(value.trial) ||
            value.trial < 1 ||
            typeof value.status !== 'string' ||
            (value.retry_of !== null &&
                (typeof value.retry_of !== 'string' || !identifier(value.retry_of))) ||
            (value.reason !== null && typeof value.reason !== 'string') ||
            !Array.isArray(value.files) ||
            !value.files.every(
                (file: unknown): file is string => typeof file === 'string'
            )
        )
            throw new Error('The cloud API returned a malformed eval attempt');
        return {
            id: value.id,
            case: value.case,
            setup: value.setup,
            trial: value.trial,
            status: value.status,
            retry_of: value.retry_of,
            reason: value.reason,
            files: value.files,
            steps:
                value.result === null ? [] : new CloudEvalShape().steps(value.result),
        };
    }
}
