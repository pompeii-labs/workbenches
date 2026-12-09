import type { TraceDocument, TraceUsage } from './contracts.js';

export function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};
}

export function entries(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.map(record) : [];
}

export function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function number(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function duration(start: unknown, end: unknown): number | undefined {
    const first = number(start);
    const last = number(end);
    return first !== undefined && last !== undefined && last >= first
        ? last - first
        : undefined;
}

export function usage(
    value: unknown,
    keys: Record<keyof TraceUsage, string>
): TraceUsage | undefined {
    const source = record(value);
    const result = Object.fromEntries(
        Object.entries(keys).flatMap(([key, native]) => {
            const count = number(source[native]);
            return count !== undefined && count >= 0 ? [[key, count]] : [];
        })
    );
    return Object.keys(result).length > 0 ? result : undefined;
}

export function jsonLines(source: string): Record<string, unknown>[] {
    return source
        .split(/\r?\n/u)
        .filter((line) => line.trim())
        .map((line) => record(JSON.parse(line)));
}

export function missing(document: TraceDocument): void {
    for (const key of ['runner_version', 'model', 'file_changes'] as const) {
        if (document[key] === undefined) document.missing.push(`/${key}`);
    }
    document.messages.forEach((message, index) => {
        if (message.content === undefined)
            document.missing.push(`/messages/${index}/content`);
        if (message.role !== 'assistant') return;
        for (const key of ['model', 'usage'] as const) {
            if (message[key] === undefined)
                document.missing.push(`/messages/${index}/${key}`);
        }
        if (message.usage) {
            for (const key of [
                'input',
                'output',
                'reasoning',
                'cache_read',
                'cache_write',
            ] as const) {
                if (message.usage[key] === undefined)
                    document.missing.push(`/messages/${index}/usage/${key}`);
            }
        }
    });
    document.tools.forEach((tool, index) => {
        for (const key of ['input', 'output', 'exit_code', 'duration_ms'] as const) {
            if (tool[key] === undefined)
                document.missing.push(`/tools/${index}/${key}`);
        }
    });
}
