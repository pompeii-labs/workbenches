import type { WorkbenchEventDraft } from '../../runs/events.js';
import type { ToolRecords } from '../records.js';
import type { RunnerEventNormalizer, RunnerSummary } from '../runner.js';
import { completionReason } from '../session.js';
import { describeTool, type ToolDescription } from '../tool.js';
import { ClaudeCodeCost } from './cost.js';

export interface ClaudeCodeEventResult {
    events: WorkbenchEventDraft[];
}

/** Native types that carry nothing a Workbench client needs. */
const QUIET_TYPES = new Set([
    'rate_limit_event',
    'keep_alive',
    'command_lifecycle',
    'control_request',
    'control_response',
    'control_cancel_request',
]);

const QUIET_SYSTEM_SUBTYPES = new Set([
    'init',
    'status',
    'thinking_tokens',
    'hook_started',
    'hook_response',
    'task_started',
    'task_updated',
    'task_notification',
    'background_tasks_changed',
]);

/** The file operation each Claude Code editing tool performs. */
const FILE_OPERATIONS = new Map([
    ['write', 'write'],
    ['edit', 'edit'],
    ['multiedit', 'edit'],
    ['notebookedit', 'edit'],
]);

const FAILURE_PREFIX = 'Claude Code session failed';

/**
 * Normalizes Claude Code's stream-json output for one process. Tool state and
 * the cost baseline span the process; the reply summary covers the
 * turn begun last. Only output that belongs to the host's turn is its reply:
 * subagent text and background turns never are.
 */
export class ClaudeCodeEventAdapter implements RunnerEventNormalizer {
    private readonly tools = new Map<
        string,
        { name: string; description: ToolDescription; target: string | undefined }
    >();
    private readonly completedTools = new Set<string>();
    private messageId: string | undefined;
    private outputId: string | undefined;
    private readonly cost: ClaudeCodeCost;
    /** The model calls of the running native turn, and every one already counted. */
    private readonly turnGenerations = new Set<string>();
    private readonly countedGenerations = new Set<string>();
    /** The model call now streaming, and what the turn's streamed calls were charged. */
    private streamingGeneration: string | undefined;
    private streamedCharge: number | undefined;
    private finalText = '';
    private turnCompleted = false;
    private reason: string | undefined;
    private failure: string | undefined;
    private loginExpired = false;

    /** `cost` turns the session's cumulative total into per-turn costs. */
    constructor(
        private readonly options: { cost?: ClaudeCodeCost; records?: ToolRecords } = {}
    ) {
        this.cost = options.cost ?? ClaudeCodeCost.fresh();
    }

    beginTurn(): void {
        this.finalText = '';
        this.turnCompleted = false;
        this.reason = undefined;
        this.failure = undefined;
        this.loginExpired = false;
    }

    consume(value: unknown, reply = true, recordTools = true): ClaudeCodeEventResult {
        const event = record(value);
        if (!event) return marker('malformed');
        const type = string(event.type);
        if (!type) return marker('unknown');
        if (QUIET_TYPES.has(type)) return { events: [] };
        if (type === 'assistant') return this.assistant(event, reply, recordTools);
        if (type === 'stream_event') {
            this.streamed(event);
            return { events: [] };
        }
        if (type === 'user') return this.user(event, recordTools);
        if (type === 'result') return this.result(event, reply);
        if (type === 'system') {
            const subtype = string(event.subtype) ?? 'unknown';
            return QUIET_SYSTEM_SUBTYPES.has(subtype)
                ? { events: [] }
                : marker(`system.${subtype}`);
        }
        return marker(type);
    }

    summary(): RunnerSummary {
        return {
            finalText: this.finalText,
            turnCompleted: this.turnCompleted,
            ...(this.reason ? { completionReason: this.reason } : {}),
            ...(this.failure ? { failureMessage: failureMessage([this.failure]) } : {}),
        };
    }

    /**
     * Takes the request ids of the model calls in the running native turn,
     * subagents included, that nothing took before. Several frames of one call
     * share an id, and each id is taken once.
     */
    takeGenerations(): string[] {
        const taken = [...this.turnGenerations];
        this.turnGenerations.clear();
        return taken;
    }

    /**
     * Takes what the gateway's own replies said the running native turn was
     * charged, or undefined when none did. Those calls need no lookup.
     */
    takeCharge(): number | undefined {
        const charge = this.streamedCharge;
        this.streamedCharge = undefined;
        return charge;
    }

    /** What the native result said went wrong in the turn, unredacted. */
    failureDetail(): string | undefined {
        return this.failure;
    }

    /** Whether the turn failed because the login is dead: expired and not renewable, or revoked. */
    expiredLogin(): boolean {
        return this.loginExpired;
    }

    private assistant(
        event: Record<string, unknown>,
        reply: boolean,
        recordTools: boolean
    ): ClaudeCodeEventResult {
        const message = record(event.message);
        const main = !string(event.parent_tool_use_id);
        // Claude Code marks a reply it could not make because the login is dead.
        if (event.error === 'authentication_failed') this.loginExpired = true;
        const generation = string(event.request_id);
        if (generation && !this.countedGenerations.has(generation)) {
            this.countedGenerations.add(generation);
            this.turnGenerations.add(generation);
        }
        if (main) this.streamingGeneration = generation;
        const events: WorkbenchEventDraft[] = [];
        for (const block of blocks(message?.content)) {
            const kind = string(block.type);
            if (kind === 'text' && main && reply) {
                const text = string(block.text);
                if (!text) continue;
                const messageId = string(message?.id) ?? 'unknown';
                if (!this.outputId || messageId !== this.messageId) {
                    this.messageId = messageId;
                    this.outputId = `output_${crypto.randomUUID()}`;
                }
                this.finalText += text;
                events.push({ type: 'output.text', data: { id: this.outputId, text } });
            } else if (kind === 'tool_use') {
                events.push(...this.toolStarted(block, recordTools));
            }
        }
        return { events };
    }

    /**
     * OpenRouter ends each streamed reply with what it charged. The stream does
     * not name its call, but the call's assistant frames arrive before its end.
     * Subagent calls are not streamed, and a call on the person's own provider
     * key reports only the gateway's fee, so both keep their lookup.
     */
    private streamed(event: Record<string, unknown>): void {
        if (string(event.parent_tool_use_id)) return;
        const native = record(event.event);
        const type = string(native?.type);
        if (type === 'message_start') this.streamingGeneration = undefined;
        if (type !== 'message_delta' || !this.streamingGeneration) return;
        const usage = record(native?.usage);
        const cost = number(usage?.cost);
        if (cost === undefined || cost < 0 || usage?.is_byok === true) return;
        if (this.turnGenerations.delete(this.streamingGeneration))
            this.streamedCharge = (this.streamedCharge ?? 0) + cost;
    }

    private user(
        event: Record<string, unknown>,
        recordTools: boolean
    ): ClaudeCodeEventResult {
        const events: WorkbenchEventDraft[] = [];
        for (const block of blocks(record(event.message)?.content)) {
            if (string(block.type) === 'tool_result') {
                events.push(...this.toolCompleted(block, event, recordTools));
            }
        }
        return { events };
    }

    private toolStarted(
        block: Record<string, unknown>,
        recordTools: boolean
    ): WorkbenchEventDraft[] {
        const id = string(block.id);
        if (!id || this.tools.has(id)) return [];
        const name = string(block.name) ?? 'tool';
        const input = toolInput(record(block.input));
        const description = describeTool(name, input, undefined);
        this.tools.set(id, { name, description, target: string(input?.filePath) });
        if (recordTools) this.options.records?.start(id, block.input);
        return [{ type: 'tool.started', data: { id, name, ...description } }];
    }

    private toolCompleted(
        block: Record<string, unknown>,
        event: Record<string, unknown>,
        recordTools: boolean
    ): WorkbenchEventDraft[] {
        const id = string(block.tool_use_id);
        if (!id) return [];
        const tool = this.tools.get(id);
        const name = tool?.name ?? 'tool';
        const description =
            tool?.description ?? describeTool(name, undefined, undefined);
        const failed = block.is_error === true;
        const result = record(event.tool_use_result);
        if (
            recordTools &&
            this.options.records &&
            tool &&
            result?.detachedToolCall !== true
        ) {
            const child = string(event.agent_id);
            const finished = string(event.timestamp);
            const seconds = number(result?.durationSeconds);
            const duration =
                number(result?.durationMs) ??
                number(result?.totalDurationMs) ??
                (seconds !== undefined ? seconds * 1000 : undefined);
            this.options.records.complete({
                id,
                name,
                failed,
                ...(block.content !== undefined || event.tool_use_result !== undefined
                    ? {
                          output:
                              event.tool_use_result !== undefined
                                  ? {
                                        content: block.content,
                                        result: event.tool_use_result,
                                    }
                                  : block.content,
                      }
                    : {}),
                ...(child ? { native_session_id: child } : {}),
                ...(finished ? { finished_at: finished } : {}),
                ...(duration !== undefined ? { duration_ms: duration } : {}),
                ...(result?.truncated === true ||
                result?.truncatedByTokenCap === true ||
                number(result?.persistedOutputSize) !== undefined
                    ? { runner_truncated: true }
                    : {}),
            });
        }
        if (this.completedTools.has(id)) return [];
        this.completedTools.add(id);
        const events: WorkbenchEventDraft[] = [];
        if (!tool) {
            events.push({ type: 'tool.started', data: { id, name, ...description } });
        }
        events.push({
            type: 'tool.completed',
            data: {
                id,
                name,
                ...description,
                status: failed ? 'failed' : 'completed',
                ...(failed
                    ? { error_code: 'runner_error', message: 'Tool failed in runner' }
                    : {}),
            },
        });
        const operation = FILE_OPERATIONS.get(name.toLowerCase());
        if (!failed && operation && tool?.target) {
            events.push({
                type: 'file.changed',
                data: { path: tool.target, operation },
            });
        }
        return events;
    }

    private result(
        event: Record<string, unknown>,
        reply: boolean
    ): ClaudeCodeEventResult {
        const events: WorkbenchEventDraft[] = [];
        this.turnGenerations.clear();
        const usage = this.usage(event);
        if (usage) events.push({ type: 'usage.updated', data: usage });
        if (!reply) return { events };
        this.turnCompleted = true;
        if (event.is_error === true) {
            this.failure = resultFailure(event);
            return { events };
        }
        this.reason = completionReason(string(event.stop_reason) ?? 'completed');
        events.push({ type: 'turn.completed', data: { reason: this.reason } });
        return { events };
    }

    private usage(event: Record<string, unknown>): Record<string, unknown> | undefined {
        const usage = record(event.usage);
        const input = number(usage?.input_tokens);
        const output = number(usage?.output_tokens);
        const cacheRead = number(usage?.cache_read_input_tokens);
        const cacheWrite = number(usage?.cache_creation_input_tokens);
        const charge = this.takeCharge();
        const cost = this.cost.delta(number(event.total_cost_usd)) ?? charge;
        const tokens = [input, output, cacheRead, cacheWrite].filter(
            (value): value is number => value !== undefined
        );
        const data = compact({
            kind: 'delta',
            total_tokens:
                tokens.length > 0
                    ? tokens.reduce((sum, value) => sum + value, 0)
                    : undefined,
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cacheRead,
            cache_write_tokens: cacheWrite,
            cost_usd: cost,
        });
        return Object.keys(data).length > 1 ? data : undefined;
    }
}

/**
 * A safe failure message. Details are joined in order, credentials the caller
 * names and long token-like strings are redacted, and the result is bounded.
 */
export function failureMessage(
    details: Array<string | undefined>,
    secrets: Iterable<string> = []
): string {
    let detail = details
        .filter((value): value is string => Boolean(value?.trim()))
        .join(' ')
        .replaceAll(/\s+/gu, ' ')
        .trim();
    for (const secret of [...secrets]
        .filter((value) => value.length >= 4)
        .toSorted((left, right) => right.length - left.length)) {
        detail = detail.replaceAll(secret, '[redacted]');
    }
    detail = detail.replaceAll(/[A-Za-z0-9_\-.+/=]{24,}/gu, '[redacted]');
    return detail ? `${FAILURE_PREFIX}: ${detail.slice(0, 300)}` : FAILURE_PREFIX;
}

function resultFailure(event: Record<string, unknown>): string {
    const errors = Array.isArray(event.errors)
        ? event.errors.filter((value): value is string => typeof value === 'string')
        : [];
    return (
        string(event.result) ??
        errors[0] ??
        string(event.subtype) ??
        'Claude Code reported an error'
    );
}

/** Claude Code names file paths `file_path` and `notebook_path`. */
function toolInput(input: Record<string, unknown> | undefined) {
    if (!input) return undefined;
    const path = string(input.file_path) ?? string(input.notebook_path);
    return path ? { ...input, filePath: path } : input;
}

function marker(nativeType: string): ClaudeCodeEventResult {
    return {
        events: [
            {
                type: 'runner.event',
                data: {
                    native_type: /^[\w.:/-]{1,64}$/u.test(nativeType)
                        ? nativeType
                        : 'unknown',
                },
            },
        ],
    };
}

function blocks(content: unknown): Record<string, unknown>[] {
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) => {
        const value = record(block);
        return value ? [value] : [];
    });
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(value).filter((entry) => entry[1] !== undefined)
    );
}

export function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

export function string(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
