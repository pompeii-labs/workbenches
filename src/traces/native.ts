import { describeTool } from '../runners/tool.js';
import type { PreparedRuntime } from '../runtimes/contracts.js';
import type {
    RunnerTraceAdapter,
    TraceArtifact,
    TraceDocument,
    TraceRequest,
} from './contracts.js';
import { missing, record } from './record.js';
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
                record(tool.input),
                undefined
            ).target;
            if (target) tool.target = target;
        }
        missing(document);
        // Redact parsed values before serializing, so escaped secrets cannot survive.
        return {
            trace: document,
            native: {
                name: `native.${this.extension}`,
                bytes: new TextEncoder().encode(redaction.text(source)),
            },
        };
    }
}

/** Reads exactly one matching session file within the caller's native state. */
export function sessionFile(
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
