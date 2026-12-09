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

export class PiTrace extends NativeTrace {
    readonly runner = 'pi';
    protected readonly extension = 'jsonl';

    protected command(request: TraceRequest): string[] {
        return sessionFile(request, `*_${request.sessionId}.jsonl`);
    }

    protected convert(source: string, sessionId: string): TraceDocument {
        const rows = jsonLines(source);
        if (rows[0]?.type !== 'session' || rows[0].id !== sessionId) throw new Error();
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
            if (row.type !== 'message') continue;
            const message = record(row.message);
            const role = message.role;
            const blocks = entries(message.content);
            if (role === 'user' || role === 'assistant' || role === 'system') {
                const counts = usage(message.usage, {
                    input: 'input',
                    output: 'output',
                    reasoning: 'reasoning',
                    cache_read: 'cacheRead',
                    cache_write: 'cacheWrite',
                });
                const model = text(message.model);
                trace.messages.push({
                    role,
                    ...(text(row.id) ? { id: String(row.id) } : {}),
                    ...(text(row.parentId) ? { parent_id: String(row.parentId) } : {}),
                    ...(message.content !== undefined
                        ? { content: message.content }
                        : {}),
                    ...(message.sections !== undefined ||
                    message.toolsAdded !== undefined ||
                    message.toolsRemoved !== undefined
                        ? {
                              context: {
                                  ...(message.sections !== undefined
                                      ? { sections: message.sections }
                                      : {}),
                                  ...(message.toolsAdded !== undefined
                                      ? { tools_added: message.toolsAdded }
                                      : {}),
                                  ...(message.toolsRemoved !== undefined
                                      ? { tools_removed: message.toolsRemoved }
                                      : {}),
                              },
                          }
                        : {}),
                    ...(model ? { model } : {}),
                    ...(counts ? { usage: counts } : {}),
                });
                if (model) trace.model = model;
            }
            if (role === 'bashExecution') {
                const id = text(row.id);
                if (!id) throw new Error();
                const exit = number(message.exitCode);
                trace.tools.push({
                    id,
                    name: 'bash',
                    ...(message.command !== undefined
                        ? { input: { command: message.command } }
                        : {}),
                    ...(message.output !== undefined ? { output: message.output } : {}),
                    ...(exit !== undefined && Number.isInteger(exit)
                        ? { exit_code: exit }
                        : {}),
                });
            }
            for (const block of blocks) {
                if (block.type !== 'toolCall') continue;
                const id = text(block.id);
                const name = text(block.name);
                if (!id || !name) throw new Error();
                const tool: TraceTool = {
                    id,
                    name,
                    ...(block.arguments !== undefined
                        ? { input: block.arguments }
                        : {}),
                };
                tools.set(id, tool);
                trace.tools.push(tool);
            }
            if (role === 'toolResult') {
                const tool = tools.get(String(message.toolCallId));
                if (!tool) throw new Error();
                if (message.content !== undefined) tool.output = message.content;
                const elapsed = number(message.durationMs);
                if (elapsed !== undefined && elapsed >= 0) tool.duration_ms = elapsed;
                const details = record(message.details);
                if (details.diff !== undefined) {
                    const input = record(tool.input);
                    const path = text(input.path);
                    if (path) {
                        trace.file_changes ??= [];
                        trace.file_changes.push({ path, patch: details.diff });
                    }
                }
            }
        }
        return trace;
    }
}
