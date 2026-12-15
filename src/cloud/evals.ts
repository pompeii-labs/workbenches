import { setTimeout as pause } from 'node:timers/promises';
import type { EvalV2ReportDocument } from '../evals/v2/report.js';
import { RegistryClient } from '../registry/client.js';
import { RegistryRequestError } from '../registry/error.js';
import type { CloudClient } from './client.js';
import { type CloudEvalPlan, CloudEvalPlanning } from './evalplan.js';
import { CloudEvalShape } from './evalshape.js';

export interface CloudEvalListing extends Record<string, unknown> {
    id: string;
    status: string;
    created_at: string;
    /** The evaluated Workbench as org/name. */
    workbench: string;
    /** Null when that version was deleted. */
    version: string | null;
}

export interface CloudEval extends CloudEvalListing {
    status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
    progress: Record<
        | 'pending'
        | 'running'
        | 'grading'
        | 'graded'
        | 'ungraded'
        | 'broken'
        | 'not_run',
        number
    >;
    cost_usd: number | null;
    cost_unknown: boolean;
    max_cost_usd: number | null;
    stop_reason: 'cap_reached' | 'unknown_cost' | 'cancelled' | 'failed' | null;
    error?: string | null;
    workbench_id: string;
    version_id: string;
    plan: CloudEvalPlan;
    result: EvalV2ReportDocument | null;
}

/** Planning checks every image and commit the eval names, and a start plans again. */
const planningTimeout = 60_000;

/** Owns eval requests and replaceable, read-only observation on workbenches.dev. */
export class CloudEvals {
    constructor(private readonly client: Pick<CloudClient, 'request'>) {}

    async plan(body: Record<string, unknown>): Promise<CloudEvalPlan> {
        const value = await this.client.request('/v1/evals', {
            method: 'POST',
            body: { ...body, dry_run: true },
            timeout: planningTimeout,
        });
        if (!RegistryClient.isRecord(value))
            throw new Error('The cloud API returned a malformed eval plan');
        return CloudEvalPlanning.parse(value.plan);
    }

    async start(
        body: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<CloudEval> {
        const request = { ...body, idempotency_key: crypto.randomUUID() };
        for (let attempt = 0; ; attempt++) {
            try {
                return this.parse(
                    await this.client.request('/v1/evals', {
                        method: 'POST',
                        body: request,
                        timeout: planningTimeout,
                        ...(signal ? { signal } : {}),
                    })
                );
            } catch (error) {
                if (signal?.aborted || attempt >= 2 || !this.retryable(error))
                    throw error;
                await pause(3_000 * 2 ** attempt, undefined, signal ? { signal } : {});
            }
        }
    }

    async read(id: string, signal?: AbortSignal): Promise<CloudEval> {
        const value = this.parse(
            await this.client.request(this.path(id), signal ? { signal } : {})
        );
        if (value.id !== id)
            throw new Error('The cloud API returned a different eval id');
        return value;
    }

    async list(): Promise<CloudEvalListing[]> {
        const value = await this.client.request('/v1/evals?limit=20');
        const record = RegistryClient.isRecord;
        if (!record(value) || !Array.isArray(value.evals)) this.fail('evals');
        return value.evals.map((row: unknown) => {
            if (
                !record(row) ||
                typeof row.id !== 'string' ||
                typeof row.status !== 'string' ||
                typeof row.created_at !== 'string' ||
                typeof row.workbench !== 'string' ||
                (row.version !== null && typeof row.version !== 'string')
            )
                this.fail('evals');
            return {
                ...row,
                id: row.id,
                status: row.status,
                created_at: row.created_at,
                workbench: row.workbench,
                version: row.version,
            };
        });
    }

    async remove(id: string): Promise<void> {
        await this.client.request(this.path(id), { method: 'DELETE' });
    }

    async cancel(id: string): Promise<CloudEval> {
        const value = this.parse(
            await this.client.request(`${this.path(id)}/cancel`, {
                method: 'POST',
                body: {},
            })
        );
        if (value.id !== id)
            throw new Error('The cloud API returned a different eval id');
        return value;
    }

    async *follow(initial: CloudEval, signal: AbortSignal): AsyncGenerator<CloudEval> {
        let current = initial;
        let fingerprint = '';
        let failures = 0;
        const started = Date.now();
        while (!signal.aborted) {
            const next = JSON.stringify([
                current.status,
                current.progress,
                current.cost_usd,
                current.cost_unknown,
                current.stop_reason,
            ]);
            if (next !== fingerprint) {
                fingerprint = next;
                yield current;
            }
            if (current.status !== 'queued' && current.status !== 'running') return;
            try {
                await pause(
                    Math.min(
                        30_000,
                        3_000 *
                            2 **
                                Math.max(
                                    failures,
                                    Math.floor((Date.now() - started) / 60_000)
                                )
                    ),
                    undefined,
                    { signal }
                );
                current = await this.read(initial.id, signal);
                failures = 0;
            } catch (error) {
                if (signal.aborted) return;
                if (!this.retryable(error) || ++failures >= 5) throw error;
            }
        }
    }

    progress(value: CloudEval): string {
        const { progress, plan } = value;
        const done =
            progress.graded + progress.ungraded + progress.broken + progress.not_run;
        const total = plan.cases.length * plan.setups.length * plan.trials;
        return `${done} of ${total} attempts done, ${value.cost_usd === null ? 'unknown cost' : `$${value.cost_usd.toFixed(4)}`}${value.cost_unknown ? ' (cost incomplete)' : ''}`;
    }

    /** What interrupted sessions cost, which no attempt in the report holds. */
    unreported(value: CloudEval): string | undefined {
        const extra = (value.cost_usd ?? 0) - (value.result?.summary.cost.known ?? 0);
        if (extra < 0.005 && !(value.cost_unknown && value.status === 'cancelled'))
            return undefined;
        return `Interrupted sessions spent ${extra < 0.005 ? 'an unknown amount' : `$${extra.toFixed(2)}${value.cost_unknown ? ' or more' : ''}`} on top of that.`;
    }

    incomplete(value: CloudEval): boolean {
        return (
            value.status !== 'completed' ||
            value.stop_reason !== null ||
            !value.result ||
            value.result.status !== 'completed' ||
            value.result.attempts.some((row) => row.status !== 'graded') ||
            value.progress.pending +
                value.progress.running +
                value.progress.grading +
                value.progress.ungraded +
                value.progress.broken +
                value.progress.not_run >
                0
        );
    }

    path(id: string): string {
        if (!/^wbe_[a-z0-9]{24}$/.test(id))
            throw new Error('Cloud eval commands require an eval ID (wbe_...)');
        return `/v1/evals/${id}`;
    }

    private retryable(error: unknown): boolean {
        return error instanceof RegistryRequestError
            ? error.status === 408 || error.status === 429 || error.status >= 500
            : error instanceof Error &&
                  error.message.startsWith('Could not reach the Workbench registry:');
    }

    private parse(value: unknown): CloudEval {
        const record = RegistryClient.isRecord;
        const money = (amount: unknown) =>
            amount === null ||
            (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0);
        if (!record(value)) this.fail('$');
        if (typeof value.id !== 'string' || !/^wbe_[a-z0-9]{24}$/.test(value.id))
            this.fail('id');
        if (
            value.status !== 'queued' &&
            value.status !== 'running' &&
            value.status !== 'completed' &&
            value.status !== 'failed' &&
            value.status !== 'cancelled'
        )
            this.fail('status');
        if (!this.counts(value.progress)) this.fail('progress');
        if (
            !money(value.cost_usd) ||
            !(value.cost_usd === null || typeof value.cost_usd === 'number')
        )
            this.fail('cost_usd');
        if (
            !money(value.max_cost_usd) ||
            !(value.max_cost_usd === null || typeof value.max_cost_usd === 'number')
        )
            this.fail('max_cost_usd');
        if (typeof value.cost_unknown !== 'boolean') this.fail('cost_unknown');
        if (
            value.stop_reason !== null &&
            value.stop_reason !== 'cap_reached' &&
            value.stop_reason !== 'unknown_cost' &&
            value.stop_reason !== 'cancelled' &&
            value.stop_reason !== 'failed'
        )
            this.fail('stop_reason');
        if (
            value.error !== undefined &&
            value.error !== null &&
            typeof value.error !== 'string'
        )
            this.fail('error');
        if (
            typeof value.workbench_id !== 'string' ||
            typeof value.version_id !== 'string' ||
            typeof value.workbench !== 'string' ||
            (value.version !== null && typeof value.version !== 'string') ||
            typeof value.created_at !== 'string'
        )
            this.fail('identity');
        const plan = CloudEvalPlanning.parse(value.plan);
        if (value.result !== null && !new CloudEvalShape().read(value.result))
            this.fail('result');
        if (value.result !== null && value.result.id !== value.id)
            this.fail('result.id');
        return {
            ...value,
            id: value.id,
            status: value.status,
            progress: value.progress,
            cost_usd: value.cost_usd,
            cost_unknown: value.cost_unknown,
            max_cost_usd: value.max_cost_usd,
            stop_reason: value.stop_reason,
            workbench_id: value.workbench_id,
            version_id: value.version_id,
            workbench: value.workbench,
            version: value.version,
            created_at: value.created_at,
            plan,
            result: value.result,
            ...(value.error === undefined ? {} : { error: value.error }),
        };
    }

    private counts(value: unknown): value is CloudEval['progress'] {
        return (
            RegistryClient.isRecord(value) &&
            [
                'pending',
                'running',
                'grading',
                'graded',
                'ungraded',
                'broken',
                'not_run',
            ].every(
                (key) =>
                    typeof value[key] === 'number' &&
                    Number.isSafeInteger(value[key]) &&
                    value[key] >= 0
            )
        );
    }

    private fail(field: string): never {
        throw new Error(`The cloud API returned a malformed eval at ${field}`);
    }
}
