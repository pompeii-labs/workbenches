import type { TraceDocument, TraceRequest, TraceTool } from '../../traces/contracts.js';
import { NativeTrace, sessionFile } from '../../traces/native.js';
import {
    entries,
    jsonLines,
    number,
    record,
    text,
    usage,
} from '../../traces/record.js';

export class ClaudeCodeTrace extends NativeTrace {
    readonly runner = 'claude-code';
    protected readonly extension = 'jsonl';

    protected command(request: TraceRequest): string[] {
        return sessionFile(request, `${request.sessionId}.jsonl`, true);
    }

    protected convert(source: string, sessionId: string): TraceDocument {
        const rows = jsonLines(source);
        if (!rows.some((row) => row.sessionId === sessionId)) throw new Error();
        const trace: TraceDocument = {
            trace: 1,
            runner: this.runner,
            session_id: sessionId,
            messages: [],
            tools: [],
            missing: [],
        };
        const tools = new Map<string, TraceTool>();
        for (const row of rows) {
            if (row.sessionId !== undefined && row.sessionId !== sessionId)
                throw new Error();
            const version = text(row.version);
            if (version) trace.runner_version = version;
            const message = record(row.message);
            const role = message.role;
            const blocks = entries(message.content);
            if (role === 'user' || role === 'assistant' || role === 'system') {
                const counts = usage(message.usage, {
                    input: 'input_tokens',
                    output: 'output_tokens',
                    reasoning: 'reasoning_tokens',
                    cache_read: 'cache_read_input_tokens',
                    cache_write: 'cache_creation_input_tokens',
                });
                const model = text(message.model);
                trace.messages.push({
                    role,
                    ...(text(row.uuid) ? { id: String(row.uuid) } : {}),
                    ...(text(row.parentUuid)
                        ? { parent_id: String(row.parentUuid) }
                        : {}),
                    ...(message.content !== undefined
                        ? { content: message.content }
                        : {}),
                    ...(model ? { model } : {}),
                    ...(counts ? { usage: counts } : {}),
                });
                if (model) trace.model = model;
            }
            for (const block of blocks) {
                if (block.type === 'tool_use') {
                    const id = text(block.id);
                    const name = text(block.name);
                    if (!id || !name) throw new Error();
                    const tool: TraceTool = {
                        id,
                        name,
                        ...(block.input !== undefined ? { input: block.input } : {}),
                    };
                    tools.set(id, tool);
                    trace.tools.push(tool);
                }
                if (block.type === 'tool_result') {
                    const tool = tools.get(String(block.tool_use_id));
                    if (!tool) throw new Error();
                    if (block.content !== undefined) tool.output = block.content;
                    const result = record(row.toolUseResult);
                    const elapsed = number(result.durationMs);
                    const exit = number(result.exitCode);
                    if (elapsed !== undefined && elapsed >= 0)
                        tool.duration_ms = elapsed;
                    if (exit !== undefined && Number.isInteger(exit))
                        tool.exit_code = exit;
                    const path = text(result.filePath);
                    if (
                        path &&
                        (result.structuredPatch !== undefined ||
                            result.type === 'create' ||
                            result.type === 'update')
                    ) {
                        trace.file_changes ??= [];
                        trace.file_changes.push({
                            path,
                            ...(result.structuredPatch !== undefined
                                ? { patch: result.structuredPatch }
                                : {}),
                        });
                    }
                }
            }
        }
        return trace;
    }
}
