import type { EvalV2ReportDocument } from '../evals/v2/report.js';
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
    files: string[];
    result: EvalV2ReportDocument['attempts'][number] | null;
    reason: string | null;
}

/** Owns paginated attempt inspection, shared by show and finished-work restoration. */
export class CloudEvalAttempts {
    constructor(
        private readonly client: Pick<CloudClient, 'request'>,
        private readonly evals: CloudEvals
    ) {}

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
        return attempts;
    }

    private parse(value: unknown): CloudEvalAttempt {
        const record = RegistryClient.isRecord;
        if (
            !record(value) ||
            typeof value.id !== 'string' ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.id) ||
            typeof value.case !== 'string' ||
            typeof value.setup !== 'string' ||
            !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.case) ||
            !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.setup) ||
            typeof value.trial !== 'number' ||
            !Number.isSafeInteger(value.trial) ||
            value.trial < 1 ||
            typeof value.status !== 'string' ||
            ![
                'pending',
                'running',
                'grading',
                'graded',
                'ungraded',
                'broken',
                'not_run',
            ].includes(value.status) ||
            (value.retry_of !== null &&
                (typeof value.retry_of !== 'string' ||
                    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
                        value.retry_of
                    ))) ||
            (value.reason !== null && typeof value.reason !== 'string') ||
            ![value.agent_cost_usd, value.judge_cost_usd].every(
                (cost) =>
                    cost === null ||
                    (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)
            ) ||
            !Array.isArray(value.files) ||
            !value.files.every(
                (file: unknown): file is string =>
                    typeof file === 'string' &&
                    ['work', 'reply', 'transcript', 'records'].includes(file)
            )
        )
            throw new Error('The cloud API returned a malformed eval attempt');
        if (value.result !== null && !new CloudEvalShape().readAttempt(value.result))
            throw new Error('The cloud API returned a malformed eval attempt result');
        return {
            id: value.id,
            case: value.case,
            setup: value.setup,
            trial: value.trial,
            status: value.status,
            files: value.files,
            result: value.result,
            reason: value.reason,
        };
    }
}
