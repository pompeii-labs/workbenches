import type { RunnerConnectionSelection } from '../connections/store.js';
import type { ResolvedRunnerConfiguration } from '../models/index.js';
import type { WorkbenchEventDraft } from '../runs/events.js';
import type { ResolvedWorkbench, RuntimeProcessHandle } from '../types.js';

/**
 * A session's saved progress: plain JSON a host stores whole and passes back
 * to the same runner's session after a restart. Each runner defines its own
 * shape and refuses progress another runner saved.
 */
export interface RunnerSessionProgress {
    /** The runner that saved it. OpenCode progress from earlier releases has none. */
    readonly runner?: string;
    /** The runtime command a stdin runner attaches to. */
    readonly handle?: RuntimeProcessHandle;
}

export const RUNNER_CAPABILITIES = [
    'streaming_text',
    'tool_events',
    'file_events',
    'usage',
    'permissions',
    'questions',
    'multi_turn',
    'steering',
    'image_input',
    'image_generation',
    'session_resume',
    'cancellation',
    'failures',
    'unknown_events',
] as const;

export type RunnerCapability = (typeof RUNNER_CAPABILITIES)[number];
export type RunnerCapabilityStatus = 'supported' | 'degraded' | 'unsupported';

export interface RunnerCapabilitySupport {
    status: RunnerCapabilityStatus;
    detail?: string;
}

export interface VerifiedRunnerSurface {
    version: string;
    surfaces: string[];
}

export interface RunnerAdapterDeclaration {
    native: {
        command: string;
        verified: VerifiedRunnerSurface[];
    };
    capabilities: Record<RunnerCapability, RunnerCapabilitySupport>;
}

export interface RunnerTurnResult {
    reason?: string;
}

/** The completion reason for a response the model's output limit cut off. */
export const TRUNCATED_REASON = 'length';

/** The `run.failed` message and code for a run whose final response was cut off. */
export const TRUNCATED_FAILURE = {
    message:
        "The model's output limit cut off the final response, so the work is unfinished",
    code: 'output_truncated',
} as const;

/**
 * Maps a native stop reason onto the reason runners report: every provider's
 * spelling of "hit the output limit" becomes `length`.
 */
export function completionReason(native: string): string {
    return ['length', 'max_tokens', 'max_output_tokens'].includes(native)
        ? TRUNCATED_REASON
        : native;
}

export interface RunnerInputDelivery {
    delivered: Promise<void>;
}

export interface RunnerImageInput {
    data: string;
    mimeType: string;
    name?: string;
}

export interface RunnerPromptInput {
    text: string;
    images?: RunnerImageInput[];
}

export type RunnerInput = string | RunnerPromptInput;

export interface NormalizedRunnerInput {
    text: string;
    images: RunnerImageInput[];
}

export type RunnerPermissionDecision = 'allow_once' | 'allow_always' | 'reject';

export interface RunnerPermissionRequest {
    id: string;
    action: string;
    resources: string[];
    message: string;
    allowAlways: boolean;
}

export interface RunnerQuestionOption {
    label: string;
    description?: string;
}

export interface RunnerQuestionPrompt {
    question: string;
    header?: string;
    options: RunnerQuestionOption[];
    multiple: boolean;
    custom: boolean;
}

export interface RunnerQuestionRequest {
    id: string;
    questions: RunnerQuestionPrompt[];
}

export type RunnerQuestionResponse =
    | { outcome: 'answered'; answers: string[][] }
    | { outcome: 'rejected' };

export interface RunnerResumeOptions {
    /** The input message that began the turn to resume. */
    inputMessageId?: string;
}

export interface RunnerSession {
    /** Plain JSON to store atomically with the events delivered to the host. */
    progress?(): RunnerSessionProgress;
    readonly id: string | undefined;
    prompt(input: RunnerInput): Promise<RunnerTurnResult>;
    steer?(input: RunnerInput): Promise<RunnerInputDelivery>;
    followUp?(input: RunnerInput): Promise<void>;
    /**
     * Picks a turn back up after the event stream was lost or the engine
     * restarted, emitting what was produced in the meantime once and in order.
     * Only runners that can read a session's history implement it.
     */
    resumeTurn?(options?: RunnerResumeOptions): Promise<RunnerTurnResult>;
    cancelTurn(): Promise<void>;
    close(): Promise<void>;
}

export function normalizeRunnerInput(input: RunnerInput): NormalizedRunnerInput {
    const value = typeof input === 'string' ? { text: input } : input;
    const text = value.text.trim();
    if (!text) throw new Error('input must not be empty');
    const images = (value.images ?? []).map((image, index) => {
        const mimeType = image.mimeType.trim().toLowerCase();
        const data = image.data.trim();
        if (!mimeType.startsWith('image/')) {
            throw new Error(`image ${index + 1} must use an image MIME type`);
        }
        if (!data) throw new Error(`image ${index + 1} data must not be empty`);
        const name = image.name?.trim();
        return {
            data,
            mimeType,
            ...(name ? { name } : {}),
        };
    });
    return { text, images };
}

export interface RunnerSessionHost {
    /** Best-effort diagnostics, separate from portable events and never awaited. */
    recordTool?(record: RunnerToolRecord): void | Promise<void>;
    emit(event: WorkbenchEventDraft): Promise<void>;
    requestPermission(
        request: RunnerPermissionRequest
    ): Promise<RunnerPermissionDecision>;
    requestQuestion(request: RunnerQuestionRequest): Promise<RunnerQuestionResponse>;
    /**
     * Withdraws a pending permission or question the runner no longer needs
     * answered. The host stops offering it and records it as rejected; its
     * pending promise settles as a rejection. An unknown or settled id is ignored.
     */
    withdrawRequest?(id: string): Promise<void>;
}

/** One finished native tool call. Text is redacted before being bounded. */
export interface RunnerToolRecord {
    id: string;
    name: string;
    input?: string;
    output?: string;
    failed: boolean;
    exit_code?: number;
    duration_ms?: number;
    native_session_id?: string;
    finished_at?: string;
    runner_truncated?: boolean;
    input_original_bytes?: number;
    output_original_bytes?: number;
}

export interface RunnerSessionContext {
    id: string;
    directory: string;
    nativeSessionId?: string;
}

export interface RunnerSessionStartOptions {
    progress?: RunnerSessionProgress;
    workbench: ResolvedWorkbench;
    workspaceDirectory: string;
    environment: Record<string, string | undefined>;
    configuration: ResolvedRunnerConfiguration;
    host: RunnerSessionHost;
    session?: RunnerSessionContext;
    authentication?: RunnerConnectionSelection;
}

export interface RunnerSessionAdapter {
    readonly runner: string;
    readonly declaration: RunnerAdapterDeclaration;
    start(options: RunnerSessionStartOptions): Promise<RunnerSession>;
}
