import { describeTool } from '../runners/tool.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type {
    RunnerTraceAdapter,
    TraceArtifact,
    TraceDocument,
    TraceRequest,
    TraceUsage,
} from './contracts.js';
import { TraceRedaction } from './redaction.js';

/** Collection has no host storage and never writes to the portable event stream. */
export abstract class NativeTrace implements RunnerTraceAdapter {
    abstract readonly runner: string;
    protected abstract readonly extension: 'json' | 'jsonl';
    protected abstract command(request: TraceRequest): string[];
    protected abstract convert(source: string, sessionId: string): TraceDocument;

    async collect(
        runtime: Pick<PreparedRuntime, 'execute'>,
        request: TraceRequest
    ): Promise<TraceArtifact> {
        if (!/^[A-Za-z0-9_-]+$/u.test(request.sessionId)) {
            throw new Error('Trace collection needs a native session id');
        }
        const redaction = new TraceRedaction(request.secrets);
        let source: string;
        try {
            const result = await runtime.execute({
                ...request.invocation,
                command: this.command(request),
            });
            if (result.code !== 0 || !result.stdout.trim()) throw new Error();
            source = result.stdout;
        } catch {
            throw new Error(`${this.runner} native session record is unavailable`);
        }
        let trace: TraceDocument;
        try {
            trace = this.convert(source, request.sessionId);
            if (trace.session_id !== request.sessionId || trace.messages.length === 0) {
                throw new Error();
            }
        } catch {
            // A native parser error can quote the transcript, so never expose its cause.
            throw new Error(
                `${this.runner} native session record is invalid or incomplete`
            );
        }
        const document = redaction.document(trace);
        for (const tool of document.tools) {
            const target = describeTool(
                tool.name,
                this.record(tool.input),
                undefined
            ).target;
            if (target) tool.target = target;
        }
        this.missing(document);
        // Redact parsed values before serializing, so escaped secrets cannot survive.
        return {
            trace: document,
            native: {
                name: `native.${this.extension}`,
                bytes: new TextEncoder().encode(redaction.text(source)),
            },
        };
    }

    protected record(value: unknown): Record<string, unknown> {
        return value !== null && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value))
            : {};
    }

    protected entries(value: unknown): Record<string, unknown>[] {
        return Array.isArray(value) ? value.map((entry) => this.record(entry)) : [];
    }

    protected text(value: unknown): string | undefined {
        return typeof value === 'string' && value.length > 0 ? value : undefined;
    }

    protected number(value: unknown): number | undefined {
        return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    }

    protected duration(start: unknown, end: unknown): number | undefined {
        const first = this.number(start);
        const last = this.number(end);
        return first !== undefined && last !== undefined && last >= first
            ? last - first
            : undefined;
    }

    protected usage(
        value: unknown,
        keys: Record<keyof TraceUsage, string>
    ): TraceUsage | undefined {
        const source = this.record(value);
        const result = Object.fromEntries(
            Object.entries(keys).flatMap(([key, native]) => {
                const count = this.number(source[native]);
                return count !== undefined && count >= 0 ? [[key, count]] : [];
            })
        );
        return Object.keys(result).length > 0 ? result : undefined;
    }

    protected jsonLines(source: string): Record<string, unknown>[] {
        return source
            .split(/\r?\n/u)
            .filter((line) => line.trim())
            .map((line) => this.record(JSON.parse(line)));
    }

    protected missing(document: TraceDocument): void {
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
            for (const key of [
                'input',
                'output',
                'exit_code',
                'duration_ms',
            ] as const) {
                if (tool[key] === undefined)
                    document.missing.push(`/tools/${index}/${key}`);
            }
        });
    }

    /** Reads exactly one matching session file within the caller's native state. */
    protected sessionFile(
        request: TraceRequest,
        pattern: string,
        projects = false
    ): string[] {
        return [
            '/bin/sh',
            '-c',
            [
                'set -eu',
                'root=$1',
                'pattern=$2',
                'test -d "$root"',
                'test ! -L "$root"',
                ...(projects ? ['test ! -L "$root/projects"'] : []),
                `set -- "$root"/${projects ? 'projects/*/' : ''}$pattern`,
                'test "$#" -eq 1',
                'test -f "$1"',
                'test ! -L "$1"',
                `test ! -L "\${1%/*}"`,
                'cat -- "$1"',
            ].join('\n'),
            'workbench-trace',
            request.directory,
            pattern,
        ];
    }
}
