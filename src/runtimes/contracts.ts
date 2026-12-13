import type { EvalBundle } from '../evals/core/files.js';
import type {
    CollectedOutput,
    OutcomeSink,
    RuntimeOutcomeCollection,
} from '../outcomes/collection.js';
import type {
    ResolvedWorkbench,
    RunnerInvocation,
    RuntimeProcessHandle,
    SpawnedRunner,
    WorkbenchWorkspaceBinding,
} from '../types.js';
import type { PreflightResult } from '../workbench/preflight.js';
import type { TarEntry } from './staging/tar.js';

export type RuntimePhase =
    | 'resolve'
    | 'prepare'
    | 'mount'
    | 'bind'
    | 'preflight'
    | 'launch'
    | 'cancel'
    | 'collect'
    | 'cleanup';

export interface RuntimeAsset {
    path: string;
    access: 'read-only' | 'read-write';
    workspace?: string;
    state?: boolean;
    git?: boolean;
}

export interface RuntimeCredentialBinding {
    runtime: string;
    runner: string;
    directory: string;
}

/**
 * The native credential files a runtime keeps for its runner, addressed by
 * paths relative to the credential root. Contents are secrets: callers never
 * print or log them.
 */
export interface RuntimeCredentialFiles {
    /** The file's contents, or undefined when it does not exist. */
    read(path: string): Promise<string | undefined>;
    /** Replaces the file, readable only by the runner. */
    write(path: string, contents: string): Promise<void>;
}

/** The only facts a runtime knows about the runner it launches. */
export interface RuntimeRunnerContract {
    /** The runner CLI the runtime must provide. */
    executable: string;
    /** The runner holds its session open over piped standard input. */
    standardInput: boolean;
    /** Variables the runner reads for its own credentials, forwarded into a sandbox when set. */
    credentialVariables?: string[];
    /** The environment that points the runner at a mounted credential root. */
    credentialEnvironment?(root: string): Record<string, string>;
}

/**
 * What a runtime prepares. An image build never launches the runner, so it
 * carries neither the runner contract nor credential storage.
 */
export type RuntimePrepareRequest = RuntimeBuildRequest | RuntimeExecutionRequest;

/** Preparation that only builds the runtime image. */
export interface RuntimeBuildRequest extends RuntimePrepareFields {
    purpose: 'build';
    runner?: never;
    credentials?: never;
}

/** Preparation for launching the Workbench's runner. Without a purpose, it is a run. */
export interface RuntimeExecutionRequest extends RuntimePrepareFields {
    purpose?: 'connect' | 'run';
    /** What the runtime needs to know about the Workbench's runner. */
    runner: RuntimeRunnerContract;
    credentials?: RuntimeCredentialBinding;
}

interface RuntimePrepareFields {
    signal?: AbortSignal;
    workbench: ResolvedWorkbench;
    workspaceDirectory: string;
    environment: Record<string, string | undefined>;
    assets: RuntimeAsset[];
    authorizations?: { hostDocker: boolean };
    /** The caller accepted a local GPU requirement GPU discovery could not confirm. */
    allowUncheckedGpu?: boolean;
    run?: { id: string; scope: string };
    outcome?: { directory: string; home?: string };
    repository?: { name: string; revision: string; delivery: 'none' | 'pr' };
}

export interface RuntimeCommandOptions {
    network?: 'none' | 'bridge';
    readOnly?: boolean;
}

export interface RuntimeCommandResult {
    code: number;
    stdout: string;
    stderr: string;
}

export interface RuntimeSessionOptions {
    stdin: 'ignore' | 'pipe';
}

export interface RuntimeServiceBinding {
    hostname: string;
    port: number;
}

export interface RuntimeService {
    process: SpawnedRunner;
    resolveUrl(reportedUrl: string): Promise<string>;
}

export interface RuntimeInfrastructureMetadata {
    provider: string;
    duration_ms: number;
    maximum_duration_ms?: number;
    resources?: {
        cpu_count?: number;
        memory_mb?: number;
    };
    cost:
        | {
              kind: 'estimated';
              currency: 'USD';
              amount_usd: number;
              source: string;
          }
        | {
              kind: 'unavailable';
              currency: 'USD';
          };
}

export interface RuntimePreparation {
    kind: 'host' | 'image';
    reference?: string;
    immutableReference?: string;
    action?: 'pulled' | 'built' | 'cache-hit';
    cacheKey?: string;
    excludedPaths?: string[];
}

/** A server the agent announced with `wbx preview` and the runtime accepted. */
export interface RuntimePreview {
    name: string;
    port: number;
}

/** Where a runtime's accepted previews and announcement warnings go. */
export interface RuntimePreviewListener {
    available(preview: RuntimePreview): Promise<void>;
    warn(message: string): void;
}

/**
 * The `wbx` announcements of a runtime that carries them from its sandbox
 * itself. Every announcement is validated before the listener sees it.
 */
export interface RuntimePreviewFeed {
    /** Starts following announcements and passes each accepted preview to `listener`, in order. */
    watch(listener: RuntimePreviewListener): void;
    /** Reads the control file again and passes on anything the follower missed. */
    refresh(): Promise<void>;
    /** Passes on what is left, then stops, so no preview follows the run's end. */
    close(): Promise<void>;
}

/**
 * A signed URL that reaches one sandbox port without further credentials.
 * Both values are credentials: never log, print, store in an event, or show
 * them to anyone but the person the preview is for.
 */
export interface RuntimeSignedPreviewUrl {
    url: string;
    /** Expires the URL early through `expireSignedPreviewUrl`. */
    token: string;
}

export interface RuntimeStagedFiles {
    readonly directory: string;
    cleanup(): Promise<void>;
}

export interface PreparedRuntime {
    readonly name: string;
    readonly workbench: ResolvedWorkbench;
    readonly workspaceDirectory: string;
    readonly environment: Record<string, string | undefined>;
    readonly workspaces: WorkbenchWorkspaceBinding[];
    readonly preparation?: RuntimePreparation;
    /**
     * The id of the remote sandbox backing this runtime, once one exists. A
     * remote runtime reports it so a host can keep it and reconnect later. Local
     * runtimes leave it out.
     */
    readonly sandboxId?: string | undefined;
    readonly nativeAuthentication: 'persistent' | 'unavailable';
    /** The runner credential store this runtime mounts, when the host can write it directly. */
    readonly credentials?: RuntimeCredentialFiles | undefined;
    /**
     * Where the person's own runner sign-ins are inside this runtime, when the
     * host named their directory, as a worker does for the starting member.
     */
    readonly credentialRoot?: string | undefined;
    pathFor(hostPath: string): string;
    /** Copies finished host workspace files to directory, or returns bounded remote entries. Excludes Git metadata, refuses special files, and leaves out links that leave the workspace, reporting each path. */
    readonly captureWorkspace?:
        | ((
              directory: string,
              onOmitted?: (path: string) => void
          ) => Promise<TarEntry[] | undefined>)
        | undefined;
    /** Stages engine-owned grading files under the workspace's .git directory after the runner has stopped. */
    readonly stageFiles?:
        | ((directory: string) => Promise<RuntimeStagedFiles>)
        | undefined;
    /** Stages an in-memory grading bundle without reading host files. */
    readonly stageBundle?:
        | ((bundle: EvalBundle) => Promise<RuntimeStagedFiles>)
        | undefined;
    preflight(): Promise<PreflightResult>;
    execute(
        invocation: RunnerInvocation,
        options?: RuntimeCommandOptions
    ): Promise<RuntimeCommandResult>;
    interact(invocation: RunnerInvocation): Promise<number>;
    launch(invocation: RunnerInvocation): SpawnedRunner;
    /** Replays a command's stdout from its start and binds its input and exit. */
    attachSession?(handle: RuntimeProcessHandle): SpawnedRunner;
    launchSession(
        invocation: RunnerInvocation,
        options: RuntimeSessionOptions
    ): SpawnedRunner;
    launchService(
        buildInvocation: (binding: RuntimeServiceBinding) => RunnerInvocation
    ): RuntimeService;
    cancel(process: SpawnedRunner): void;
    /**
     * Ports the engine listens on itself for this runtime, such as a runner
     * server, which a run's preview may never claim.
     */
    reservedPorts?(): number[];
    /**
     * The run's `wbx` announcements, for a runtime that carries them from its
     * sandbox itself. Present after `preflight` when the runtime staged the
     * helper. A host runtime leaves it out: the engine reads its control file.
     */
    readonly previews?: RuntimePreviewFeed | undefined;
    /**
     * Mints a new signed URL for `port`, valid for `ttlSeconds`, on every call.
     * Only a port of a preview this run announced is accepted. The URL and its
     * token are credentials that the engine never logs or emits.
     */
    readonly previewUrl?:
        | ((port: number, ttlSeconds: number) => Promise<RuntimeSignedPreviewUrl>)
        | undefined;
    /** Expires a signed URL that `previewUrl` minted for `port` before its time. */
    readonly expireSignedPreviewUrl?:
        | ((port: number, token: string) => Promise<void>)
        | undefined;
    infrastructure?(): Promise<RuntimeInfrastructureMetadata | undefined>;
    collectOutcome?(store: OutcomeSink): Promise<RuntimeOutcomeCollection | undefined>;
    /** Capture repository changes during execution without finalizing or caching them. */
    snapshotRepository?(
        store: OutcomeSink
    ): Promise<RuntimeOutcomeCollection | undefined>;
    /** Collect returned files and links without finalizing native state or workspace diffs. */
    collectOutput?(store: OutcomeSink): Promise<CollectedOutput | undefined>;
    finalizeOutcome?(): Promise<void>;
    /**
     * Ends the runtime like `cleanup`, but keeps its remote sandbox, stopped,
     * for `keepMinutes` so a later run can reattach it. Only a provider whose
     * platform can stop a sandbox and keep its disk implements it.
     */
    readonly suspend?: ((keepMinutes: number) => Promise<void>) | undefined;
    /**
     * Ends the runtime like `cleanup` once a run that announced a preview is
     * over, but keeps its remote sandbox running for `minutes` from now so the
     * previews stay reachable. Credential files are removed from the sandbox
     * first. Calling it again while the sandbox lingers sets the deadline
     * again, counted from then. `cleanup` deletes a lingering sandbox and
     * `suspend` stops and keeps it.
     */
    readonly linger?: ((minutes: number) => Promise<void>) | undefined;
    cleanup(): Promise<void>;
}

/**
 * Where a provider runs a Workbench: on the host, in a container that mounts
 * host directories, or in a sandbox the engine copies files into.
 */
export type RuntimePlacement = 'host' | 'container' | 'sandbox';

export interface RuntimeProvider {
    readonly name: string;
    readonly placement: RuntimePlacement;
    prepare(request: RuntimePrepareRequest): Promise<PreparedRuntime>;
}
