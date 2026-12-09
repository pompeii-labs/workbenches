import type { PreparedRuntime } from '../runtimes/contracts.js';
import type { RunnerInvocation } from '../types.js';

export interface TraceUsage {
    input?: number;
    output?: number;
    reasoning?: number;
    cache_read?: number;
    cache_write?: number;
}

export interface TraceMessage {
    id?: string;
    parent_id?: string;
    role: 'user' | 'assistant' | 'system';
    content?: unknown;
    /** Native prompt sections and tool declarations, without replaying patches. */
    context?: unknown;
    model?: string;
    usage?: TraceUsage;
}

export interface TraceTool {
    id: string;
    name: string;
    input?: unknown;
    output?: unknown;
    target?: string;
    exit_code?: number;
    duration_ms?: number;
}

export interface TraceFileChange {
    path: string;
    patch?: unknown;
}

export interface TraceDocument {
    trace: 1;
    runner: string;
    session_id: string;
    runner_version?: string;
    model?: string;
    messages: TraceMessage[];
    tools: TraceTool[];
    file_changes?: TraceFileChange[];
    /** JSON pointers to fields the native record does not supply. */
    missing: string[];
}

export interface TraceArtifact {
    trace: TraceDocument;
    native: { name: string; bytes: Uint8Array };
}

export interface TraceRequest {
    sessionId: string;
    /** Runtime-native session directory, not a host filesystem path. */
    directory: string;
    /** The native launch environment and working directory. Command is replaced. */
    invocation: RunnerInvocation;
    /** Every secret value injected by the host, including those not named like credentials. */
    secrets: readonly string[];
}

export interface RunnerTraceAdapter {
    collect(
        runtime: Pick<PreparedRuntime, 'execute'>,
        request: TraceRequest
    ): Promise<TraceArtifact>;
}
