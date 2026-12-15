import type { WorkbenchEvent } from '../runs/events.js';

/** Usage fields as runners report them, where input leaves out cache reads and writes. */
const SOURCES = [
    ['cost_usd', 'cost'],
    ['input_tokens', 'input'],
    ['cache_read_tokens', 'cache_read'],
    ['cache_write_tokens', 'cache_write'],
    ['output_tokens', 'output'],
    ['reasoning_tokens', 'reasoning'],
] as const;

type ReportedUsage = Record<(typeof SOURCES)[number][1], number>;

/**
 * A run's usage. `input` counts every prompt token, cached or not, as the
 * OpenTelemetry GenAI conventions do; `cache_read` and `cache_write` are the
 * parts of it served from or written to a provider cache. `cost` is what the
 * runner estimated, or null when it reported none, as on a subscription.
 */
export interface EvalUsage {
    cost: number | null;
    cost_unknown?: true;
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    reasoning: number;
}

function empty(): ReportedUsage {
    return {
        cost: 0,
        input: 0,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
    };
}

/** Collects a native final turn and usage, including length recovery. */
export class EvalReply {
    private readonly text = new Map<string, string>();
    private turnUsage = empty();
    private readonly reported = empty();
    private costReported = false;
    private costUnknown = false;
    failed = false;
    subscription = false;
    route: { model: string; provider: string; method: string } | undefined;

    consume(event: Pick<WorkbenchEvent, 'type' | 'data'>): void {
        const data = event.data;
        if (!record(data)) return;
        if (event.type === 'run.started' && record(data.model_route)) {
            const route = data.model_route;
            if (
                typeof route.canonical === 'string' &&
                typeof route.provider === 'string'
            )
                this.route = {
                    model: route.canonical,
                    provider: route.provider,
                    method: typeof route.method === 'string' ? route.method : '',
                };
            this.subscription = route.method === 'oauth';
        }
        if (event.type === 'turn.started') {
            this.text.clear();
            this.turnUsage = empty();
        }
        if (event.type === 'run.failed') this.failed = true;
        if (event.type === 'output.text' && typeof data.text === 'string') {
            const id = typeof data.id === 'string' ? data.id : 'response';
            this.text.set(id, (this.text.get(id) ?? '') + data.text);
        }
        if (event.type !== 'usage.updated') return;
        if (data.cost_unknown === true) this.costUnknown = true;
        for (const [source, target] of SOURCES) {
            const value = data[source];
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
                continue;
            if (target === 'cost') this.costReported = true;
            const delta =
                data.kind === 'delta'
                    ? value
                    : Math.max(0, value - this.turnUsage[target]);
            this.turnUsage[target] += delta;
            this.reported[target] += delta;
        }
    }

    get usage(): EvalUsage {
        const reported = this.reported;
        const input = reported.input + reported.cache_read + reported.cache_write;
        const used = input + reported.output > 0;
        return {
            cost:
                this.subscription || this.costUnknown || (used && !this.costReported)
                    ? null
                    : reported.cost,
            ...(!this.subscription && this.costUnknown ? { cost_unknown: true } : {}),
            input,
            cache_read: reported.cache_read,
            cache_write: reported.cache_write,
            output: reported.output,
            reasoning: reported.reasoning,
        };
    }

    get finalResponse(): string {
        return Array.from(this.text.values()).at(-1) ?? '';
    }
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
