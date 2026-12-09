import type { TraceDocument, TraceRequest, TraceTool } from '../../traces/contracts.js';
import { NativeTrace } from '../../traces/native.js';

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
        const value = this.record(JSON.parse(source));
        const info = this.record(value.info);
        if (info.id !== sessionId || !Array.isArray(value.messages)) throw new Error();
        const trace: TraceDocument = {
            trace: 1,
            runner: this.runner,
            session_id: sessionId,
            messages: [],
            tools: [],
            missing: [],
        };
        const version = this.text(info.version);
        if (version) trace.runner_version = version;
        for (const entry of this.entries(value.messages)) {
            const message = entry.info ? this.record(entry.info) : entry;
            const role = message.role ?? message.type;
            const parts = this.entries(entry.parts ?? message.content);
            if (role === 'user' || role === 'assistant' || role === 'system') {
                const model = this.record(message.model);
                const modelId = this.text(message.modelID) ?? this.text(model.modelID);
                const tokens = this.record(message.tokens);
                const cache = this.record(tokens.cache);
                const counts = this.usage(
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
                    ...(this.text(message.id) ? { id: String(message.id) } : {}),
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
            const snapshot = this.record(message.snapshot);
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
        const state = this.record(part.state);
        const time = this.record(part.time ?? state.time);
        const metadata = this.record(state.metadata);
        const exit = this.number(metadata.exit);
        const elapsed = this.duration(
            time.ran ?? time.start,
            time.completed ?? time.end
        );
        const id = this.text(part.callID) ?? this.text(part.id);
        const name = this.text(part.tool) ?? this.text(part.name);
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
