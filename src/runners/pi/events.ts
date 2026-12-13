import type { WorkbenchEventDraft } from '../../runs/events.js';
import type { ToolRecords } from '../records.js';
import { completionReason } from '../session.js';
import { describeTool, type ToolDescription } from '../tool.js';

export interface PiAdapterResult {
    events: WorkbenchEventDraft[];
    turnCompleted: boolean;
}

export class PiEventAdapter {
    private readonly startedTools = new Set<string>();
    private readonly completedTools = new Set<string>();
    private readonly tools = new Map<
        string,
        { name: string; description: ToolDescription }
    >();
    private turnCompleted = false;
    private finalText = '';
    private sessionId: string | undefined;
    private completionReason: string | undefined;
    private failureMessage: string | undefined;
    private outputId: string | undefined;

    constructor(private readonly records?: ToolRecords) {}

    consume(value: unknown, recordTools = true): PiAdapterResult {
        const event = record(value);
        if (!event) return this.native('malformed');
        const type = string(event.type);
        if (!type) return this.native('unknown');

        if (type === 'session') {
            this.sessionId ??= string(event.id);
            return this.result([]);
        }
        if (type === 'message_start') return this.messageStart(event);
        if (type === 'message_update') return this.messageUpdate(event);
        if (type === 'message_end') return this.messageEnd(event);
        if (type === 'tool_execution_start') return this.toolStart(event, recordTools);
        if (type === 'tool_execution_update') return this.result([]);
        if (type === 'tool_execution_end') return this.toolEnd(event, recordTools);
        if (type === 'turn_end') {
            this.turnCompleted = true;
            this.completionReason = messageReason(record(event.message)) ?? 'completed';
            return this.result([
                {
                    type: 'turn.completed',
                    data: { reason: this.completionReason },
                },
            ]);
        }
        if (type === 'agent_end') {
            // A failed attempt Pi retries does not fail the prompt.
            if (event.willRetry === true) this.failureMessage = undefined;
            return this.result([]);
        }
        if (
            type === 'agent_settled' ||
            type === 'agent_start' ||
            type === 'turn_start'
        ) {
            return this.result([]);
        }
        if (type === 'extension_error') {
            this.failureMessage ??= 'Pi extension failed';
            return this.result([
                {
                    type: 'runner.event',
                    data: { native_type: type, status: 'error' },
                },
            ]);
        }
        return this.native(type);
    }

    summary() {
        return {
            finalText: this.finalText,
            turnCompleted: this.turnCompleted,
            ...(this.sessionId ? { sessionId: this.sessionId } : {}),
            ...(this.completionReason
                ? { completionReason: this.completionReason }
                : {}),
            ...(this.failureMessage ? { failureMessage: this.failureMessage } : {}),
        };
    }

    private messageUpdate(event: Record<string, unknown>): PiAdapterResult {
        const update = record(event.assistantMessageEvent);
        if (string(update?.type) !== 'text_delta') return this.result([]);
        const text = string(update?.delta);
        if (!text) return this.result([]);
        this.finalText += text;
        this.outputId ??= createOutputId();
        return this.result([
            { type: 'output.text', data: { id: this.outputId, text } },
        ]);
    }

    private messageStart(event: Record<string, unknown>): PiAdapterResult {
        if (string(record(event.message)?.role) === 'assistant') {
            this.outputId = createOutputId();
        }
        return this.result([]);
    }

    private messageEnd(event: Record<string, unknown>): PiAdapterResult {
        const message = record(event.message);
        if (string(message?.role) !== 'assistant') return this.result([]);
        const usage = record(message?.usage);
        const data = usageData(usage);
        const reason = messageReason(message);
        if (reason === 'error' || reason === 'aborted') {
            this.failureMessage ??=
                reason === 'aborted' ? 'Pi turn was aborted' : 'Pi session failed';
        }
        const result = this.result(
            Object.keys(data).length > 1 ? [{ type: 'usage.updated', data }] : []
        );
        this.outputId = undefined;
        return result;
    }

    private toolStart(
        event: Record<string, unknown>,
        recordTools: boolean
    ): PiAdapterResult {
        const id = string(event.toolCallId) ?? 'unknown';
        if (this.startedTools.has(id)) return this.result([]);
        this.startedTools.add(id);
        const name = string(event.toolName) ?? 'tool';
        const description = describeTool(name, record(event.args), undefined);
        this.tools.set(id, { name, description });
        if (recordTools) this.records?.start(id, event.args);
        return this.result([
            {
                type: 'tool.started',
                data: { id, name, ...description },
            },
        ]);
    }

    private toolEnd(
        event: Record<string, unknown>,
        recordTools: boolean
    ): PiAdapterResult {
        const id = string(event.toolCallId) ?? 'unknown';
        const started = this.tools.get(id);
        const name = string(event.toolName) ?? started?.name ?? 'tool';
        const input = record(event.args);
        const description = input
            ? describeTool(name, input, undefined)
            : (started?.description ?? describeTool(name, undefined, undefined));
        const target = description.target;
        const events: WorkbenchEventDraft[] = [];
        if (!this.startedTools.has(id)) {
            this.startedTools.add(id);
            events.push({
                type: 'tool.started',
                data: { id, name, ...description },
            });
        }
        if (!this.completedTools.has(id)) {
            this.completedTools.add(id);
            const failed = event.isError === true;
            if (recordTools && this.records) {
                const result = record(event.result);
                const truncation = record(record(result?.details)?.truncation);
                const duration = number(event.durationMs);
                const exit = number(record(result?.structuredContent)?.exit_code);
                this.records.complete({
                    id,
                    name,
                    failed,
                    ...(event.result !== undefined ? { output: event.result } : {}),
                    ...(truncation?.truncated === true
                        ? { runner_truncated: true }
                        : {}),
                    ...(exit !== undefined ? { exit_code: exit } : {}),
                    ...(duration !== undefined ? { duration_ms: duration } : {}),
                });
            }
            events.push({
                type: 'tool.completed',
                data: {
                    id,
                    name,
                    ...description,
                    status: failed ? 'failed' : 'completed',
                    ...(failed
                        ? {
                              error_code: 'runner_error',
                              message: 'Tool failed in runner',
                          }
                        : {}),
                },
            });
            const changed = changedFile(name, target);
            if (!failed && changed) {
                events.push({ type: 'file.changed', data: changed });
            }
        }
        return this.result(events);
    }

    private native(nativeType: string): PiAdapterResult {
        return this.result([
            { type: 'runner.event', data: { native_type: nativeType } },
        ]);
    }

    private result(events: WorkbenchEventDraft[]): PiAdapterResult {
        return { events, turnCompleted: this.turnCompleted };
    }
}

function createOutputId(): string {
    return `output_${crypto.randomUUID()}`;
}

function usageData(usage: Record<string, unknown> | undefined) {
    const cost = record(usage?.cost);
    return compact({
        kind: 'delta',
        total_tokens: number(usage?.totalTokens),
        input_tokens: number(usage?.input),
        output_tokens: number(usage?.output),
        cache_read_tokens: number(usage?.cacheRead),
        cache_write_tokens: number(usage?.cacheWrite),
        cost_usd: number(cost?.total),
        ...(usage && number(cost?.total) === undefined ? { cost_unknown: true } : {}),
    });
}

function messageReason(message: Record<string, unknown> | undefined) {
    const reason = string(message?.stopReason) ?? string(message?.reason);
    return reason ? completionReason(reason) : undefined;
}

function changedFile(name: string, target: string | undefined) {
    if (!target) return undefined;
    const operation = new Map([
        ['write', 'write'],
        ['edit', 'edit'],
        ['patch', 'edit'],
        ['apply_patch', 'edit'],
    ]).get(name.toLowerCase());
    return operation ? { path: target, operation } : undefined;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(value).filter((entry) => entry[1] !== undefined)
    );
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function string(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
