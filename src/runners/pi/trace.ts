import type { TraceDocument, TraceRequest, TraceTool } from '../../traces/contracts.js';
import { NativeTrace } from '../../traces/native.js';

export class PiTrace extends NativeTrace {
    readonly runner = 'pi';
    protected readonly extension = 'jsonl';

    protected command(request: TraceRequest): string[] {
        return this.sessionFile(request, `*_${request.sessionId}.jsonl`);
    }

    protected convert(source: string, sessionId: string): TraceDocument {
        const rows = this.jsonLines(source);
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
            const message = this.record(row.message);
            const role = message.role;
            const blocks = this.entries(message.content);
            if (role === 'user' || role === 'assistant' || role === 'system') {
                const counts = this.usage(message.usage, {
                    input: 'input',
                    output: 'output',
                    reasoning: 'reasoning',
                    cache_read: 'cacheRead',
                    cache_write: 'cacheWrite',
                });
                const model = this.text(message.model);
                trace.messages.push({
                    role,
                    ...(this.text(row.id) ? { id: String(row.id) } : {}),
                    ...(this.text(row.parentId)
                        ? { parent_id: String(row.parentId) }
                        : {}),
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
                const id = this.text(row.id);
                if (!id) throw new Error();
                const exit = this.number(message.exitCode);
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
                const id = this.text(block.id);
                const name = this.text(block.name);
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
                const elapsed = this.number(message.durationMs);
                if (elapsed !== undefined && elapsed >= 0) tool.duration_ms = elapsed;
                const details = this.record(message.details);
                if (details.diff !== undefined) {
                    const input = this.record(tool.input);
                    const path = this.text(input.path);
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
