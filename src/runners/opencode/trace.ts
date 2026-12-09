import type { TraceDocument, TraceRequest, TraceTool } from '../../traces/contracts.js';
import { NativeTrace } from '../../traces/native.js';
import { duration, entries, number, record, text, usage } from '../../traces/record.js';

export class OpenCodeTrace extends NativeTrace {
    readonly runner = 'opencode';
    protected readonly extension = 'json';

    protected command(request: TraceRequest): string[] {
        return [
            '/bin/sh',
            '-c',
            'set -eu\ncase "$(opencode --version)" in 2.*|v2.*|"opencode v2."*) exec opencode session export "$1" ;; *) exec opencode export "$1" ;; esac',
            'workbench-trace',
            request.sessionId,
        ];
    }

    protected convert(source: string, sessionId: string): TraceDocument {
        const value = record(JSON.parse(source));
        const info = record(value.info);
        if (info.id !== sessionId || !Array.isArray(value.messages)) throw new Error();
        const trace: TraceDocument = {
            trace: 1,
            runner: this.runner,
            session_id: sessionId,
            messages: [],
            tools: [],
            missing: [],
        };
        const version = text(info.version);
        if (version) trace.runner_version = version;
        for (const entry of entries(value.messages)) {
            const message = entry.info ? record(entry.info) : entry;
            const role = message.role ?? message.type;
            const parts = entries(entry.parts ?? message.content);
            if (role === 'user' || role === 'assistant' || role === 'system') {
                const model = record(message.model);
                const modelId = text(message.modelID) ?? text(model.modelID);
                const tokens = record(message.tokens);
                const cache = record(tokens.cache);
                const counts = usage(
                    { ...tokens, cacheRead: cache.read, cacheWrite: cache.write },
                    {
                        input: 'input',
                        output: 'output',
                        reasoning: 'reasoning',
                        cache_read: 'cacheRead',
                        cache_write: 'cacheWrite',
                    }
                );
                trace.messages.push({
                    role,
                    ...(text(message.id) ? { id: String(message.id) } : {}),
                    ...(message.text !== undefined
                        ? { content: message.text }
                        : Array.isArray(entry.parts ?? message.content)
                          ? { content: parts }
                          : {}),
                    ...(modelId ? { model: modelId } : {}),
                    ...(counts ? { usage: counts } : {}),
                });
                if (modelId) trace.model = modelId;
            }
            const snapshot = record(message.snapshot);
            this.files(trace, snapshot.files);
            for (const part of parts) {
                if (part.type === 'patch') this.files(trace, part.files);
                if (part.type !== 'tool') continue;
                trace.tools.push(this.tool(part));
            }
        }
        return trace;
    }

    private tool(part: Record<string, unknown>): TraceTool {
        const state = record(part.state);
        const time = record(part.time ?? state.time);
        const metadata = record(state.metadata);
        const exit = number(metadata.exit);
        const elapsed = duration(time.ran ?? time.start, time.completed ?? time.end);
        const id = text(part.callID) ?? text(part.id);
        const name = text(part.tool) ?? text(part.name);
        if (!id || !name) throw new Error();
        return {
            id,
            name,
            ...(state.input !== undefined ? { input: state.input } : {}),
            ...(state.output !== undefined || state.content !== undefined
                ? { output: state.output ?? state.content }
                : {}),
            ...(exit !== undefined && Number.isInteger(exit)
                ? { exit_code: exit }
                : {}),
            ...(elapsed !== undefined ? { duration_ms: elapsed } : {}),
        };
    }

    private files(trace: TraceDocument, value: unknown): void {
        if (!Array.isArray(value)) return;
        trace.file_changes ??= [];
        for (const path of value) {
            if (typeof path === 'string') trace.file_changes.push({ path });
        }
    }
}
