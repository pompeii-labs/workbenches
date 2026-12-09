import { REDACTED } from '../runners/redaction.js';
import type { TraceDocument } from './contracts.js';

/** Exact injected values are private even inside JSON strings and object keys. */
export class TraceRedaction {
    private readonly values: string[];

    constructor(secrets: readonly string[]) {
        this.values = [
            ...new Set(
                secrets
                    .filter(Boolean)
                    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
            ),
        ].sort((left, right) => right.length - left.length);
    }

    text(source: string): string {
        let result = source;
        for (const value of this.values) result = result.replaceAll(value, REDACTED);
        return result;
    }

    document(source: TraceDocument): TraceDocument {
        return {
            ...source,
            session_id: this.text(source.session_id),
            ...(source.model !== undefined ? { model: this.text(source.model) } : {}),
            ...(source.runner_version !== undefined
                ? { runner_version: this.text(source.runner_version) }
                : {}),
            messages: source.messages.map((message) => ({
                ...message,
                ...(message.id !== undefined ? { id: this.text(message.id) } : {}),
                ...(message.parent_id !== undefined
                    ? { parent_id: this.text(message.parent_id) }
                    : {}),
                ...(message.model !== undefined
                    ? { model: this.text(message.model) }
                    : {}),
                ...(message.content !== undefined
                    ? { content: this.value(message.content) }
                    : {}),
                ...(message.context !== undefined
                    ? { context: this.value(message.context) }
                    : {}),
            })),
            tools: source.tools.map((tool) => ({
                ...tool,
                id: this.text(tool.id),
                name: this.text(tool.name),
                ...(tool.target !== undefined
                    ? { target: this.text(tool.target) }
                    : {}),
                ...(tool.input !== undefined ? { input: this.value(tool.input) } : {}),
                ...(tool.output !== undefined
                    ? { output: this.value(tool.output) }
                    : {}),
            })),
            ...(source.file_changes !== undefined
                ? {
                      file_changes: source.file_changes.map((change) => ({
                          path: this.text(change.path),
                          ...(change.patch !== undefined
                              ? { patch: this.value(change.patch) }
                              : {}),
                      })),
                  }
                : {}),
        };
    }

    value(source: unknown): unknown {
        if (typeof source === 'string') return this.text(source);
        if (Array.isArray(source))
            return source.map((value: unknown) => this.value(value));
        if (source !== null && typeof source === 'object') {
            return Object.fromEntries(
                Object.entries(source).map(([key, value]) => [
                    this.text(key),
                    this.value(value),
                ])
            );
        }
        return source;
    }
}
