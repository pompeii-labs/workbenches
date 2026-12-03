# Workbench execution protocol

**Status:** launch standard, `protocol: 0`. The run event protocol keeps `protocol: 0` and its schema at `schemas/events/v0`. It is versioned separately from the manifest spec number, and changing it would break existing clients.

A Workbench run has an ordered event stream, identity, and one terminal result. It may contain one or more tasks as turns.

The Workbench engine, not the model or runner, reads `workbench.yml`. It resolves the versioned manifest into a canonical representation, provisions the runtime, performs preflight inside that runtime, and translates canonical inputs through the selected runner adapter.

```text
Workbench package
      ↓ resolve
Canonical Workbench
      ↓ prepare and smoke
Runtime environment
      ↓ launch
Runner adapter
      ↕ events, input, close, cancellation
Host
```

No runner is asked to interpret the Workbench manifest itself.

## Runner adapter contract

Each registered runner adapter declares the native command it drives, the exact native versions and interfaces it has been verified against, and an exhaustive capability map. The initial capability catalog covers streamed assistant text, tool events, file changes, usage, permissions, questions, multiple turns, steering, image input, image generation, native session resume, cancellation, failures, and unknown native events.

Every capability has one of three outcomes:

- `supported` passes the portable behavior defined by the shared conformance suite.
- `degraded` is usable with a documented semantic limitation.
- `unsupported` is rejected or omitted deliberately, with a documented reason.

Adapters translate native runner behavior; they do not create runner features. A capability can be `supported` only when the verified native interface exposes the behavior being normalized. The engine does not inject tools, extensions, or prompts to manufacture a missing capability. Publisher-supplied `runner_config` remains native runner configuration and does not change the adapter declaration.

An adapter cannot be registered without a verified native version, a named native interface, and an outcome for every capability. A declaration is evidence about the listed native versions and interfaces only. It is not a claim that untested future runner releases conform.

A registered runner declares its display name, executable, `runner_config` shape, stdin behavior, native credential variables, credential-root bindings, provider capabilities, native routes, and read-only authentication probe. Its optional `signIn` driver starts the runner's own documented login in the selected runtime and returns only a link, code requirement, optional device code, completion, cancellation, and one-time code submission. `RunAuth` owns invocation selection; no runner owns saved route preferences or worker key storage. `runtimeContract()` is the part a runtime provider receives.

The shared runner conformance suite exercises streamed text, tool and file lifecycle, usage, explicit permission decisions, questions, multi-turn continuity, steering, image input, cancellation, failures, and unknown native events through the normalized session boundary. It also injects reasoning, credentials, a credential inside a shell command, tool output, image data, and arbitrary future payloads and asserts that none cross that boundary, while the shell command itself crosses with its credential removed. Unknown native events become a minimal `runner.event` marker containing only their native type.

### Reference runner adapters

The reference engine registers three runners. This table is the one place their differences are listed:

| Runner | Runtimes | Mid-turn steering | Permissions and questions | MCP | Native sign-in | Login location | `runner_config` | Repository instructions | Verified versions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| OpenCode (`opencode`) | local, docker, e2b, daytona | Native, mid-turn | Native | Remote MCP servers | Native sign-in from the CLI on local and Docker, ahead of a task or through `needs_auth`. E2B and Daytona use keys only in the CLI; native there is a workbenches.dev feature | The person's login place, shared by local, Docker, and worker runs on the machine | A file or a directory | `AGENTS.md`, read by OpenCode itself | 1.18.22, 1.18.26; 2.2.2 (experimental) |
| Pi (`pi`) | local, docker, e2b, daytona | At Pi's next legal model boundary | Native extension questions; no permission protocol | Remote (HTTP) MCP servers, requires Pi 0.99 or newer | Pi 1.7 has a command-line login, which Workbench does not drive yet, so `wb auth signin pi` is unavailable. Keys work on every runtime | The person's login place, shared by local, Docker, and worker runs | A directory | Not read | 0.84.3; 1.5.0 (RPC) |
| Claude Code (`claude-code`) | local, docker, e2b, daytona | Native, at the next tool result | Native | Remote (HTTP) MCP servers | Native sign-in from the CLI on local and Docker through Claude Code's own prompt, ahead of a task or through `needs_auth`. E2B and Daytona use keys only in the CLI; native there is a workbenches.dev feature | The person's login place, shared by local, Docker, and worker runs; on a Mac, Docker keeps a second login | A JSON file with `permissions.allow`, `permissions.deny`, and `max_turns` | `CLAUDE.md`, on the local runtime only | 2.1.318 |

OpenCode runs `opencode serve` inside the runtime and is driven over its native HTTP API and event stream. OpenCode 1 (npm `opencode-ai`, the 1.18 and 1.19 releases OpenCode installs by default) is the supported default. OpenCode 2 (npm `@opencode/cli`, 2.2.2 and newer) is experimental: OpenCode still changes it between releases, so a release Workbench has not verified can break a run. Workbench tells them apart through `/api/info`, which only OpenCode 2 answers with a version. OpenCode 1 takes prompts through `prompt_async`, reports progress as message part events, and recovers from the session's message list. OpenCode 2 uses session prompts, durable execution events, session-scoped permissions and forms, integration OAuth attempts, and paginated projected messages for recovery. On both, a recovered turn asks its host again for every permission and question OpenCode still lists as pending, and an event Workbench does not recognize becomes a `runner.event` carrying only its native type. Workbench passes its configuration through `OPENCODE_CONFIG_CONTENT`. OpenCode 2 connects MCP servers in the background and a turn sees only the tools of servers already connected, so before the first prompt on OpenCode 2 Workbench waits until every enabled server in OpenCode's resolved config has connected, failed, or asked for sign-in, bounded by the longest server startup timeout. OpenCode 2 also exposes MCP tools through its Code Mode `execute` tool unless a server sets `codemode: false`; Workbench sets it for declared `mcps`, which OpenCode 1 ignores, so their tools keep the `<server>_<tool>` names that tool events and permission rules use, and on OpenCode 2 a `runner_config` server needs `"codemode": false` for the same. One-shot commands, such as the `--dry-run` translation, use OpenCode 1's arguments (`opencode run --dir`), since nothing has asked the CLI its version yet. OpenCode 1 session databases, and OpenCode 2 ones on a remote runtime, live in the session's native state. OpenCode 2 on the local runtime uses OpenCode's native database, respecting an inherited `OPENCODE_DB`, because OpenCode 2 stores provider credentials and sessions together; a wrapper asks `opencode --version` before the server starts to choose. It does not copy or export the person's host credentials. OpenCode 2 sessions created locally therefore resume on the same native database, not from a standalone Workbench session directory moved to another machine.

On the local runtime, Workbench sets `OPENCODE_CONFIG_DIR` to the session's staged config directory without changing `HOME` or `XDG_CONFIG_HOME`. OpenCode 2.2.2 and newer replace their global config location with this directory, so the person's global OpenCode config does not apply. OpenCode 1 always also loads `$XDG_CONFIG_HOME/opencode`, defaulting to `~/.config/opencode`; `OPENCODE_CONFIG_DIR` adds a directory rather than replacing that global one. When the global directory contains a config file, plugin, skill, agent, command, or mode directory, or `AGENTS.md`, each local run and resume emits one `runner.event` with `native_type: "warning"` saying which global config path applies and that results can differ on other machines. Detection lists entry names only and never reads their contents. An absent or empty global directory produces no warning. Docker, E2B, Daytona, and OpenCode 2 produce no such warning.

On Docker, OpenCode 1 reads the mounted native login and OpenCode 2 imports portable credentials into its session database and saves refreshed credentials before shutdown. Auth inspection tries OpenCode 2's `opencode auth list --format json --standalone` and falls back to OpenCode 1's `opencode auth list`, recognizing credential bullets, JSON listings, and the text integration table. Login stays in the runtime where the runner runs.

Provider keys come from invocation environment or the private Workbench key store populated by `wb auth key`. The engine first tries existing native sign-in, then keys in model-maker, OpenRouter, declared-route order, restricted to allowed routes. Inherited keys win over saved keys. `--auth native` requires native; `--auth <provider>` requires that provider's key, with no fallback. Only the selected key reaches the runner, alongside declared environment, engine bindings, and runtime-appropriate process basics. Key selection removes native credential variables; native selection removes model keys. Unrelated ambient secrets are filtered.

A missing credential can produce `authentication.requested` with a request id, offered options, and a 30-minute deadline, which supervision reports as `needs_auth`. The existing answer channel accepts `native`, a one-time code only when requested, or `retry` to recheck keys. Completion emits `authentication.completed` and the same run proceeds. Foreground presentation and detached controls use the same pending request. Codes are written once to the native process input, never emitted or echoed in receipts, and authentication control payloads are scrubbed on settle. Cancellation and expiry stop sign-in. The optional workbenches.dev service forwards worker authentication events in ordinary `events` messages and answers them with `command` kind `answer`; no sign-in terminal or raw login output is relayed.

A Claude subscription reaches OpenCode through its built-in Claude Agent provider on local and Docker. It needs OpenCode 2.2.3 or newer (experimental) and Claude Code installed and signed in inside the runtime. A Workbench allowing Anthropic uses its exact model id through `claude-agent`, with a generated pinned model definition rather than a floating alias. Claude Code owns the login and OpenCode never sees a token. Native resolution probes Claude Code in that runtime, and the route records its native `claude-login` choice only when needed. Provider variables are dropped so a key or gateway cannot bill it. Before a prompt, the adapter refuses an unsupported OpenCode release, missing Claude Agent provider, missing Claude Code executable, or absent subscription login. The reference CLI does not use this native route on E2B or Daytona.

The service is reached through a loopback port on Docker, E2B's authenticated host mapping, or a signed Daytona preview URL. Steering is delivered when OpenCode starts answering that input, and continuation refreshes runtime facts alongside the user input. Its todo tool becomes `plan.updated`, and descendant sessions contribute usage and tool activity to the owning run. OpenCode 2 announces a tool before its input is known, so its `tool.started` waits until the call is made and carries its target. OpenCode 2 asks questions as forms: unconditional string and multiselect fields are supported, a field's key names its answer and is not shown as a header, and other typed or conditional fields fail explicitly instead of silently coercing an answer.

Pi runs `pi --mode rpc` over piped standard input with `--no-context-files`, so repository context files are not read. Skills are passed with `--skill` from the staged config directory, which `PI_CODING_AGENT_DIR` makes Pi's agent directory on every runtime. Workbench stages declared `mcps` there in `mcp.json` for Pi's built-in streamable HTTP support, available since Pi 0.99. Header `${NAME}` references remain unexpanded on disk; undeclared references fail staging and servers with unset referenced variables are omitted. Each server uses `exposure: "direct"` so its tools are declared to the model and report native `mcp__<server>__<tool>` names (Pi normalizes hyphens to underscores). The person's own `~/.pi/agent/mcp.json` never applies. A package `runner_config` `mcp.json` keeps its own servers, a declared server replaces one with the same name, and without declared `mcps` the package's file is used as written. Pi 1.5.0 skips an untrusted repository's `.pi/mcp.json` at headless startup in both RPC and JSON print mode; saved trust, an explicit trust override, or a configured always-trust policy can enable it. Pi has no native permission protocol: MCP tools run without approval, like its built-in tools. Extensions ask questions through native RPC `select`, `confirm`, `input`, and `editor` dialogs. Workbench returns answers with the matching id, sends `cancelled: true` on rejection, and withdraws requests at their native timeout, turn cancellation, or session end. Only dialog titles, confirmation messages, and offered labels are persisted, never editor prefill or unrelated UI payloads. Fire-and-forget UI methods are ignored. Continuation carries the runtime reminder in the RPC message, because RPC has no synthetic part type. A turn ends at `agent_settled`, not `agent_end`, because a retry, compaction recovery, or queued input can follow `agent_end`; a failed attempt Pi retries does not fail the turn. Pi releases before `agent_settled` are not supported. A Workbench declaring `mcps` needs Pi 0.99 or newer.

Claude Code runs one long-lived `claude -p` process per session, speaking stream-json over piped standard input and output. Workbench stages a private `CLAUDE_CONFIG_DIR` holding a copy of the package skills and the MCP config, passes the package instructions with `--append-system-prompt-file` and the `runner_config` rules with `--settings`, and limits `--setting-sources` to that directory, so the person's own `~/.claude` settings, memory, and repository `.claude` settings never apply. A Workbench session keeps the config directory in its private state, so the native transcript and cumulative cost survive a `--resume`, and each launch renders the system prompt again with fresh runtime facts. Before each launch, everything else Claude Code would load from that directory, such as settings, `CLAUDE.md`, skills, agents, commands, hooks, rules, and plugins, is removed without following links, and the staged skills are copied in again. A host turn is the command its user message became, tracked through `command_lifecycle`; a native turn that no host command started is session activity, never a reply. Steering is written only while a tool call is in flight, because Claude Code folds input into a running turn only at a tool-result boundary, and is delivered when Claude Code starts it; a steer still held when the turn ends fails back to the host's follow-up queue instead of silently becoming a later turn. Permissions and `AskUserQuestion` arrive as `can_use_tool` control requests. The host's answer is returned without `updatedPermissions`, so suggested rules never persist, and an allow-always is remembered in memory for the exact tool and input. A permission message is one bounded line naming the tool and its target: the full Bash command, the file a Write or Edit changes, or the path or URL another tool reaches, then the blocked path and Claude Code's reason. Permission requests are persisted, so neither the message nor its resources ever include file content or tool arguments, and an MCP tool is identified by its tool name only. A request Claude Code cancels, as an interrupt does, gets no reply and is withdrawn from the host. Inherited `CLAUDE*` and `ANTHROPIC_*` variables are dropped, and only the selected route's variables reach the process. OpenRouter and Vercel AI Gateway are reached through `ANTHROPIC_BASE_URL` with the provider key as the bearer token. Only native authentication reads the runtime's login, in the person's login place: `~/.workbench/logins` for local and Docker runs, `logins/docker` for Docker on a Mac, and the starting member's folder on a worker. Other routes point secure storage at the session config directory, which holds no login, so a cached login never reaches a gateway. The native login's method, as `claude auth status` reports it, decides billing: a Console login reports its metered cost and a claude.ai subscription reports none. On the OpenRouter route `--include-partial-messages` is on, because OpenRouter ends each streamed reply with what it charged, and the turn's usage carries the sum. Subagent calls are not streamed, and a call on the person's own provider key reports only the gateway's fee, so their charge follows as its own usage delta before the run ends normally: the host reads `total_cost` from OpenRouter's `/api/v1/generation` endpoint with the route's key for each such call's `request_id`, retries a generation that is not found or not complete yet for up to three minutes, never counting an incomplete record as free, and reports `cost_unknown: true` for a turn whose charge it cannot read, never Claude Code's own estimate from Anthropic rates. A cancelled turn, or one stopped before its result, was still billed, so its charge is read and reported before the session closes. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` is on for the local runtime on macOS only, because on Linux it needs bubblewrap. Repository `CLAUDE.md` files are read from the host and appended to the system prompt on the local runtime; other runtimes skip them. Provider keys come from invocation environment or `wb auth key`, separately from native sign-in.

### Saved session progress

An embedding host can save `RunnerSession.progress()` as plain JSON and pass it as `progress` when starting the session through its runner or prepared runner. Claude Code and Pi progress names its `runner`, and each runner refuses progress another runner saved. OpenCode progress names none and is accepted as OpenCode's. OpenCode restores its native-id progress through `restoreProgress`, which is also available directly. Claude Code and Pi attach to the process named by their progress on a runtime with `attachSession`. A native session id without progress launches a fresh process resuming that native session, including in an adopted sandbox.

`ClaudeCodeProgress` and `PiProgress`, exported from `runners/claude-code/progress` and `runners/pi/progress`, carry the native session id, process handle, complete-line stdout byte count, the events of the next line already delivered, answered request ids, turn boundaries, and pending native acknowledgements. Pi also keeps closed dialog ids, dialog deadlines as epoch milliseconds, and whether its native resume reminder is pending. Claude Code keeps held steering, allow-always request ids, its initial cumulative cost baseline, and pending OpenRouter generation lookups. Held steering contains the queued input; keep progress in the host's private session storage. A steer whose write was in flight when progress was saved is written again after attach, and Claude Code ignores a user message whose uuid it already took. The byte count is UTF-8 bytes including line endings, and each event counts once its host `emit` resolves, so an event whose `emit` failed is sent again. Progress read after an `emit` resolves names exactly the events delivered so far, and a pending cost lookup leaves it once its usage event is delivered. The host keeps each value whole and stores it atomically with the events it received; delivery is then exactly once. An older value repeats events; a newer value skips events the host never stored.

On attach, stdout replays from the command's start through the normal native parser. Saved lines rebuild the turn, tool, request, steering, and usage state without emitting events, raising host requests, or writing stdin. At the saved boundary, open requests absent from the answered ids are raised again and pending OpenRouter charges are read and reported once. `resumeTurn()` follows the turn active at the saved boundary and returns its result, including output and an exit produced while the host was detached. With no active turn it fails with `no turn to resume`. Output ids remain stable through replay. Recovery requires the sandbox, toolbox session, command log, and stderr file to remain available; host loss does not stop a running toolbox command.

## Runtime provider contract

`PreparedRuntime.stageFiles?(directory)` stages an engine-owned grading bundle after the native runner has stopped and returns a lease with `directory` and idempotent `cleanup()`. Local uses a file copy and Docker uses a read-only container bind. Daytona implements `stageBundle?(bundle)` instead: it uploads an in-memory `EvalBundle` as a gzip tar and extracts it under the grading workspace's `.git` directory, without a host directory. Local, Docker, and Daytona stage grading files; E2B does not and grading refuses with `EVAL_CHECK_STAGING_UNAVAILABLE`. The caller releases a `stageFiles` lease before deleting its source bundle. Both optional capabilities keep validated regular files and directories out of the agent's initial assets, and runtime cleanup removes outstanding staging leases.

The engine resolves the manifest before selecting a runtime. A spec 1 manifest declares its supported runtimes in `runtimes`. A spec 0 manifest declares one `runtime`, which the engine turns into a one-entry map internally. The caller can name one with `--runtime <name>`; otherwise the first declared runtime is used, and naming an undeclared runtime fails before any preparation. The selected name is recorded with the run and its session, so a detached worker and a resumed session prepare the same runtime. `daytona` is implemented by the reference Daytona provider described below.

The `ResolvedWorkbench` a provider receives carries the selection. Providers read the selected runtime's configuration (`image`, `docker`, `class`) and the Workbench `requirements` from it, never a top-level manifest field.

Before `prepare`, the engine checks the requirements against the selected runtime. Local compares `os`, `arch`, `cpu`, and `memory_gb` with the host. Docker requires `linux` and the host architecture, and applies `cpu` and `memory_gb` as `--cpus` and `--memory` limits on every container. E2B requires `linux` and reports `arch`, `cpu`, `memory_gb`, and `disk_gb` as unchecked. A `gpu: true` requirement passes on local when GPU discovery (`nvidia-smi` on Linux, `system_profiler` on macOS) finds a GPU, and is otherwise refused with discovery's reason unless the caller passes `--allow-unchecked-gpu`. Docker accepts it when `docker info` lists the NVIDIA container runtime and adds `--gpus all` to every container, and refuses it otherwise and on macOS. E2B always refuses it. Daytona checks its class against `os`, applies `cpu`, `memory_gb`, and `disk_gb` as sandbox resources, reports `arch` as unchecked, and refuses `gpu: true` until its `gpu` class is supported. What a provider applies or could not check is returned in `PreflightResult.requirements` as `checked`, `applied`, and `unchecked` lists. Every provider implements the same lifecycle:

```ts
interface RuntimeProvider {
    name: string;
    placement: "host" | "container" | "sandbox";
    prepare(request: RuntimePrepareRequest): Promise<PreparedRuntime>;
}

type RuntimePrepareRequest =
    | (RuntimePrepareFields & { purpose: "build" })
    | (RuntimePrepareFields & {
          purpose?: "connect" | "run";
          runner: RuntimeRunnerContract;
          credentials?: { runtime: string; runner: string; directory: string };
      });

interface RuntimePrepareFields {
    workbench: ResolvedWorkbench;
    workspaceDirectory: string;
    environment: Record<string, string | undefined>;
    assets: Array<{
        path: string;
        access: "read-only" | "read-write";
        workspace?: string;
    }>;
    outcome?: { directory: string; home?: string };
}

interface RuntimeRunnerContract {
    standardInput: boolean;
    credentialEnvironment?(root: string): Record<string, string>;
}

interface PreparedRuntime {
    name: string;
    workbench: ResolvedWorkbench;
    workspaceDirectory: string;
    environment: Record<string, string | undefined>;
    workspaces: Array<{
        name: string;
        path: string;
        access: "read-only" | "read-write";
    }>;
    pathFor(hostPath: string): string;
    preflight(): Promise<PreflightResult>;
    launch(invocation: RunnerInvocation): SpawnedRunner;
    attachSession?(handle: RuntimeProcessHandle): SpawnedRunner;
    cancel(process: SpawnedRunner): void;
    infrastructure?(): Promise<{
        provider: string;
        duration_ms: number;
        maximum_duration_ms?: number;
        resources?: { cpu_count?: number; memory_mb?: number };
        cost:
            | {
                  kind: "estimated";
                  currency: "USD";
                  amount_usd: number;
                  source: string;
              }
            | { kind: "unavailable"; currency: "USD" };
    } | undefined>;
    collectOutcome?(store: OutcomeStore): Promise<RuntimeOutcomeCollection | undefined>;
    finalizeOutcome?(): Promise<void>;
    readonly suspend?: ((keepMinutes: number) => Promise<void>) | undefined;
    reservedPorts?(): number[];
    readonly previews?: RuntimePreviewFeed | undefined;
    readonly previewUrl?: ((port: number, ttlSeconds: number) => Promise<{ url: string; token: string }>) | undefined;
    readonly expireSignedPreviewUrl?: ((port: number, token: string) => Promise<void>) | undefined;
    readonly linger?: ((minutes: number) => Promise<void>) | undefined;
    cleanup(): Promise<void>;
}
```

`prepare` provisions or selects the environment, makes the workspace, Workbench package, instructions, skills, named workspaces, and runner assets available, binds the environment, and returns their runtime-visible locations. The primary workspace is read-write; immutable package assets are read-only, and each named workspace has its manifest-declared access. Generated runner state can be a separate writable ephemeral asset. Local execution resolves primary and named workspace directories and the outbox to real host paths before runner setup. Isolated providers mount or copy only the declared assets and return remapped paths.

An image build (`purpose: "build"`) never launches the runner, so its request carries no runner contract and no credential storage. Every other request carries `runner`, the only facts a provider knows about the runner it launches: whether the runner holds its session open over piped standard input, and the environment that points it at a mounted credential store. A provider never branches on a runner's name.

Providers that mount host paths, local and Docker, never read file contents and need nothing beyond the host filesystem. Providers that copy bytes into a remote sandbox, E2B and Daytona, read the package, workspace, and named workspace files through an asset source: a small interface that stats, lists, and reads files and may report Git state. The provider's dependencies take it as `assets`. The reference CLI passes the local disk, and an embedding host can pass any store that answers the same calls. The Daytona provider also takes a `RemoteTransfer`, which packs the files into archives and collects what comes back, so a host without a filesystem supplies `MemoryTransfer` and the CLI supplies `DiskTransfer`. The asset source changes where bytes come from, not which bytes are sent: selection, exclusions, size limits, and symlink rules are applied identically. The runner adapter's staging of skills and native config follows the same idea: each runner takes a staging object built over its own `RunnerFiles` interface.

Preparation must be safe to repeat with the same inputs, including after an interrupted attempt. `cleanup` must be safe to call more than once. `suspend` is an optional alternative to `cleanup` for a provider whose platform can stop a sandbox and keep its disk: it ends the runtime the same way but keeps the sandbox, stopped, for `keepMinutes` so a later run can reattach it. Only Daytona implements it, and the reference CLI never calls it. `reservedPorts` lists the ports the engine or platform listens on in the runtime, which a preview may never claim. A provider that runs the runner in a remote sandbox and carries `wbx` announcements itself exposes them as `previews` after preflight, with `previewUrl`, `expireSignedPreviewUrl`, and `linger` for the host; only Daytona does today. A provider must reject `launch` until its own preflight has succeeded. Cancellation targets the provider-owned process or remote job; cleanup still runs afterward. Durable executions supply an engine-owned outbox directory in `outcome`. Providers expose its runtime path as `WORKBENCH_OUTPUT_DIR` and implement `collectOutcome` to return changesets, artifacts, links, warnings, and their initial application state. The engine commits this collection to `OutcomeStore` before publishing `outcome.available` and ending the run. `finalizeOutcome` lets a provider release its private recovery checkpoint after that durable commit. Collection errors must not become successful empty results. Cleanup still runs; E2B preserves an original-sandbox recovery checkpoint rather than destroying uncollected work. The separate [outcomes contract](OUTCOMES.md) defines these data structures, explicit apply/export behavior, limits, and recovery semantics.

Failures are normalized at the `resolve`, `prepare`, `mount`, `bind`, `preflight`, `launch`, `cancel`, `collect`, or `cleanup` boundary and identify the selected runtime without exposing bound environment values. Runtime-native logs and identifiers are diagnostics, not additions to the portable Workbench event protocol. Providers must pass the shared runtime contract suite before being registered by the reference engine.

A launched session process can expose `handle`, a promise that resolves after its command starts, with a JSON-serializable `RuntimeProcessHandle`. Daytona's handle names `runtime: "daytona"`, `sandboxId`, `sessionId`, `commandId`, and an optional `stderrPath`. It contains identities and a sandbox file path, never a toolbox URL or credentials. After adopting that sandbox and completing preflight, `attachSession(handle)` returns a tracked process whose stdout replays from byte zero, stdin reaches the same command, and `exited` resolves with its exit code after output and stderr collection. An exited stdin command keeps its log and stderr for another attachment until cancellation or sandbox cleanup. Cancellation and cleanup stop attached commands as they stop launched ones. A missing session or command rejects the process's handle and exit promises with `RuntimeProcessMissingError` (exported from `runtimes/missing`, `code: "runtime_process_missing"`); transport failures keep their own error type. Local, Docker, and E2B omit `attachSession`.

### Reference Docker provider

The reference Docker provider accepts either a published image reference or a local build declared by `image`. Published tags are pulled and resolved to an immutable repository digest before preflight or launch. An already-present digest is reused. Local builds stage the declared context, exclude common credential stores and secret-bearing files, hash the resulting files and Dockerfile, and cache the image under that content identity. `wb run` prepares automatically; `wb build` exposes preparation without preflight or runner launch.

The provider mounts only runtime assets supplied by the engine. The primary workspace is read-write, named workspaces are mounted at `/workspaces/<name>` with their declared access, and the Workbench package is read-only. Generated runner state is a separate writable, ephemeral asset because a runner may need to update its own configuration during startup; it is discarded during runtime cleanup. Containers run as the host user where the platform provides a numeric user and group, with a read-only root filesystem and writable `/tmp` temporary filesystem. Protocol 0 does not impose implicit CPU, memory, or temporary-filesystem capacity limits beyond the declared `requirements`.

Preflight containers have networking disabled. A launched runner uses Docker's bridge network because model providers and remote MCPs require outbound access. The container receives the Workbench's declared environment, environment names used by its allowed model providers, and engine-generated runner configuration. Once a route is selected, provider environment values for routes that were not selected are removed. Values are passed by name with `--env NAME` and held only in the memory of the Docker client process, which copies them into the container; nothing is written to disk. Values do not appear in Docker command arguments. The exceptions are the paths the engine itself sets under names the Docker client reads, such as `HOME`, `PATH`, `TMPDIR`, and `XDG_*`, which are passed inline, so the client keeps its own values. A Workbench that declares one of those names (`HOME`, `PATH`, `TMPDIR`, `XDG_*`, `DOCKER_*`, `BUILDKIT_*`, `BUILDX_*`, `COMPOSE_*`) is refused at Docker preflight. On a worker, a Workbench that declares a reserved name (`PATH`, `HOME`, `TMPDIR`, `XDG_*`, `DOCKER_*`, `WORKBENCH_*`, `GIT_*`, `BUN_*`, `NODE_OPTIONS`, GitHub tokens, `SSH_AUTH_SOCK`, and runner sign-in locations) is refused before preparation, so a package cannot pull the machine's values into a member's run. The Docker client runs with the run's own environment, never the engine process's.

Long-lived runner containers use random engine-owned names and carry managed, run ID, and opaque data-scope labels. The scope is a one-way digest of the Workbench data directory, not the host path. This lets cleanup identify only containers created for the same local store. Preflight containers are not labeled because they execute synchronously under `--rm`.

Docker runs mount the person's login place, `~/.workbench/logins` or a worker member's folder through `WORKBENCH_CREDENTIAL_ROOT`, at `/workbench-credentials`, so they share the login local runs use. Claude Code on a Mac is the exception: its Docker login lives under `logins/docker` and is signed in inside the selected image, ahead of a task with `wb auth signin claude-code --runtime docker --workbench <alias>` or through a run's pending authentication request. Model keys are delivered only as selected environment, never saved in a login place. Detached runs can report `needs_auth` and continue once answered.

Multi-turn runners remain inside the selected Docker runtime. A runner that reads standard input gets a container launched with piped input. A runner with a native HTTP service starts it on a fixed container port. Docker publishes that port only to a dynamically assigned host loopback port, and the adapter connects through the resolved loopback URL. The service is never bound to an external host interface.

The reference binaries currently target macOS and Linux. Numeric host-user mapping is applied only where the host runtime exposes it. Docker Desktop uses virtualized bind mounts, so permission behavior and filesystem performance may differ from native Linux. A Workbench image must support an arbitrary numeric user, a read-only root filesystem, and writable state beneath the temporary `HOME`. The reference engine supports one-shot, detached, and multi-turn Docker execution for every registered runner.

A manifest can request `docker.engine.mode: host`. The request is inert until the caller supplies an explicit per-run authorization; the reference CLI uses `--allow-host-docker`. The provider resolves the active Docker context only when it is a local Unix socket, binds it at `/var/run/docker.sock`, passes its group when needed, and sets `DOCKER_HOST` inside the container. It then verifies both the in-image Docker CLI and an engine request during preflight. Socket paths and credentials are not package inputs.

Access to a host Docker socket is equivalent to administrative access to that Docker host and can escape the Workbench container's filesystem isolation. The grant must never be inferred from `tools: [docker]`, inherited environment, or socket presence. TCP contexts, isolated engines, and other modes are unsupported and must fail explicitly.

Nested containers resolve bind-mount sources on the host daemon, not inside the Workbench container. For that reason, a host-engine run maps its primary and named workspaces to their resolved host paths and runs the adapter from the path-preserved primary workspace. This is the documented exception to ordinary Docker paths such as `/workspace` and `/workspaces/<name>`.

### Reference E2B provider

The reference E2B provider accepts the same published OCI image or Workbench-local Dockerfile declaration as Docker. It builds and caches an E2B template, then creates a fresh secure sandbox for an execution. `E2B_API_KEY` is required by the host control plane but excluded from the runtime environment. The reference CLI uses model keys only, delivering the selected key and manifest-declared environment without allocating a host runner-login store.

E2B provisioning uses host environment `E2B_API_KEY` or the key saved with `wb auth key e2b`; it is separate from model keys and stays on the host. Model keys use `wb auth key <provider>` or invocation environment. Native sign-in on E2B is a feature of the optional workbenches.dev service, not the reference CLI.

Embedding hosts may supply native state through runtime bindings; that state stays separate from packages, workspaces, run records, events, and artifacts. The reference CLI does not create or synchronize remote login stores.

The provider copies only engine-declared runtime assets. The primary workspace is staged at `/workspace`, named workspaces at `/workspaces/<name>`, the Workbench package at `/workbench`, and other assets beneath `/runtime-assets`. Workspace selection uses tracked and unignored Git files when possible, with a filesystem walk as the non-repository fallback. Repository metadata, dependency trees, common credential directories, and common secret-bearing files are excluded. Symlinks that escape the copied root are rejected. Read-write files are rejected because workspace collection operates on directory snapshots. A separately staged asset nested beneath another asset is excluded from the parent copy and its workspace changeset.

Read-only assets are isolated copies, have their write permission bits removed as defense in depth, and are never copied back. This is not a claim that a privileged process inside the sandbox cannot modify its private copy. Read-write directories receive a synthetic Git baseline inside the sandbox. After execution, the provider collects changed paths, modes, and deletions against that baseline. It validates returned archives and commits original-byte artifacts and pending workspace changesets locally. Collection never changes host workspace files. An explicit `wb outcome <id> --apply` checks current host fingerprints against the recorded baseline and refuses conflicts before changing any file. Input and output each have a 512 MiB limit based on uncompressed file content; result storage has additional limits defined in the outcomes contract.

The selected image must include the runner, declared tools, and GNU tar with `--null` support. Git tracks every staged workspace, so the template installs `git` when the image lacks it, and `gh` too for repository runs. The runner starts with `$HOME/.local/bin` after the sandbox's own `PATH`, set through `env` on its command line, so a tool installed there without root runs by name and never shadows a command the image has. Daytona does the same. A runner's native HTTP service uses E2B's authenticated host mapping for the sandbox port, and a runner that reads standard input uses its piped transport for normal sessions.

Normal completion collects and commits outcomes before destroying the sandbox. Failure and cancellation collect partial outcomes when possible. Cleanup terminates active commands, synchronizes private native state separately, and removes local transfer files. Failed outcome collection retains a private checkpoint and pauses the original sandbox when possible. A provider lease of 60 minutes pauses a process-orphaned sandbox without retaining memory. Managed sandboxes carry the run ID and an opaque digest of the Workbench data directory. `wb clean` can list only sandboxes for the current key and scope. It can destroy only those whose run is terminal, or whose run is absent locally and whose sandbox is paused. A running sandbox with an absent local run is protected because another host may own it. A run with a pending outcome recovery checkpoint protects its original sandbox and local history from ordinary cleanup until explicit recovery or discard. Template cache entries are outside the cleanup contract.

The provider does not automatically retry template builds, sandbox creation, command starts, transfers, or native-state synchronization. Those boundaries can have an ambiguous remote outcome, so replaying them could duplicate billable work or replay mutations. A failure is terminal for that run and cleanup is still attempted. `wb outcome <run-id> --recover` explicitly collects partial work from the original scoped sandbox without starting new model work. `--discard-recovery` explicitly abandons it. Neither action implicitly applies host changes.

Foreground dispatch allows isolated Docker and E2B workers up to five minutes to become ready so a legitimate image pull or sandbox cold start is not mistaken for a failed worker. Local startup retains the short 15-second readiness bound. An exited worker still fails immediately in either case.

E2B reports sandbox duration, configured CPU and memory, and a clearly marked USD cost estimate on the terminal run event. The estimate uses the public E2B per-second rates recorded by this engine version. It is infrastructure metadata, not model usage, and never appears in `usage.updated`.

The E2B boundary differs from local and Docker execution in several intentional ways. It copies selected files rather than mounting host paths, uses keys only from the reference CLI, creates a fresh sandbox when a linked session resumes, and requires explicit host acceptance of returned workspace changes. Recovery requires the original checkpoint and provider filesystem to survive. It is not a guarantee against provider data loss or expiration, and outcome recovery is separate from native session resume. Inspecting, applying, and exporting already-collected results requires no live sandbox or runtime key.

### Reference Daytona provider

The reference Daytona provider creates a fresh Daytona sandbox from a named Daytona snapshot of the Workbench's published image for each execution. The runner runs inside the sandbox and the engine drives it from outside through Daytona's REST API. No engine code runs in the sandbox beyond the repository tools install that E2B also performs.

The image is `runtimes.daytona.image`, and the provider fails `prepare` with "The daytona runtime needs an image. Set runtimes.daytona.image." when the entry has none. There is no fallback to the docker entry's image or any other image. The reference engine refuses a Workbench-local Dockerfile build on Daytona because it only prepares named snapshots from published images; Daytona itself can build from a Dockerfile. Only the `linux` class is available. `windows`, `macos`, and `gpu` fail with "class X is not available yet", and a `gpu: true` requirement is refused. `cpu`, `memory_gb`, and `disk_gb` become the snapshot's CPU, memory, and disk, and so the sandbox's, rounded up to whole CPUs and GiB. A Workbench that declares no `cpu` gets 2 vCPUs and one that declares no `memory_gb` gets 4 GiB, because Daytona's own default of 1 vCPU and 1 GiB is too small for a runner and its tools; a declared value always wins, including a smaller one. `disk_gb` has no engine default. `arch` is reported as unchecked.

Before it creates a sandbox, the provider resolves the image to its `sha256:` digest and gets a snapshot of it ready through Daytona's snapshot API. A reference pinned with `@sha256:` is used as it is; a tag is resolved through the OCI distribution API, signing in anonymously when the registry asks for a bearer token, so public images on Docker Hub (including short names such as `debian`), GitHub Container Registry, and `images.workbenches.dev` resolve with no credential. When the registry refuses, as it does for a private image, the reference CLI asks again with the login the Docker client keeps for that registry, from `docker login` or `wb image login`, read from its credential helper, its default credential store, or its config file. That login is sent only to the registry and the token service it names, and only after anonymous access was refused. Daytona still pulls the image itself, so a private image also needs the registry added to the Daytona account. The Daytona key is never sent to a registry. An image that cannot be resolved fails `prepare` with an error that names it. The snapshot is named `wb-` followed by a hash of the digest and the CPU, memory, and disk, so every run and every Workbench with the same image and resources shares one snapshot, made from the image pinned to its digest. Daytona refuses resources on a sandbox created from a snapshot, so they belong to the snapshot; the labels, environment, `autoStopInterval`, and `ttlMinutes` stay on the sandbox. An active snapshot is used at once. A missing one is created, and one that is pending, pulling, or building is waited on for up to 30 minutes, a limit separate from the 10 minute sandbox start limit. Two runs that create the same snapshot at once both wait on the one Daytona keeps. A snapshot in `error` or `build_failed` is deleted and created again once, and when that fails too the run fails with Daytona's reason and the image named. A snapshot that is still being made is never deleted, not even when the wait runs out, because it is shared and finishing it serves the next run. A snapshot in any other state fails the run without being deleted. A host with its own `DaytonaClient` implements `imageDigest`, `createSnapshot`, `getSnapshot`, and `deleteSnapshot`; a host that serves private images overrides `imageDigest` to resolve them with its own registry access.

Every run checks for `git` as the sandbox user, and `--repo` runs check for `gh` too. The provider installs them as root or sudo only when one is missing, so an image that ships them works with a non-root user; a missing tool with no root access fails naming the tool. Staging directories follow the same rule on every remote provider: the engine first tries to create them as the sandbox user, which needs no root access for writable parents or directories the image pre-created; otherwise it creates them as root or sudo and fails naming the first directory when neither is available.

`DAYTONA_API_KEY` is required in the host environment and excluded from the runtime environment. `DAYTONA_API_URL` optionally selects another endpoint. The provisioning key is separate from the model-catalog providers accepted by `wb auth key`. The reference CLI uses model keys only, from `wb auth key <provider>` or invocation environment, with no host runner-login store. Native sign-in there is a feature of the optional workbenches.dev service. Environment values reach a background command through a file uploaded to the sandbox and removed before the command starts, never through the command line the toolbox keeps. Every request has a timeout, and no error message contains the key.

The staging layout and exclusion rules are the E2B ones. The primary workspace is copied to `/workspace`, named workspaces to `/workspaces/<name>`, the Workbench package to `/workbench`, other assets beneath `/runtime-assets`, and the outbox to `/outbox`. Workspace selection uses tracked and unignored Git files when the asset source reports Git state, with a filesystem walk otherwise. Repository metadata, dependency trees, common credential directories, and common secret-bearing files are excluded, symlinks that escape the copied root are rejected, and read-only assets lose their write bits. Input and output each have a 512 MiB limit by default. Read-write workspaces receive the same synthetic Git baseline, and collected changes return as pending outcomes that are applied only by an explicit `wb outcome <id> --apply`. The CLI's `DiskTransfer` writes archives to the host temporary directory, because outcome collection diffs against the archive that was sent.

The selected image must include the runner, declared tools, and GNU tar with `--null` support. The provider installs `git` in the sandbox after creating it when the image lacks it, and `gh` too for repository runs, which needs root or passwordless `sudo` and a package manager (apk, apt-get, dnf, or microdnf). A runner's native HTTP service binds `0.0.0.0:4096` in the sandbox and is reached through a signed Daytona preview URL whose token is part of the host name, so the sandbox is not made public. One-shot commands return standard error merged into standard output. Background commands stream their output over the toolbox's log WebSocket as it is written, and a dropped connection is reopened without repeating or losing output. The toolbox merges the two streams, so a background command's standard error is written to a file in the sandbox and delivered, up to its last 64 KiB, when the command exits.

A run with an outbox gets the `wbx` helper as on the local runtime. The same generated script is uploaded to `/opt/workbench/bin/wbx` with its control file at `/opt/workbench/previews/announcements.jsonl`, outside the outbox and every staged path, and the runner is launched with `PATH=/opt/workbench/bin:$PATH:$HOME/.local/bin` as a prefix of its command line, because the toolbox quotes environment values. The helper checks the port inside the sandbox. A separate toolbox session runs `tail -n +1 -F` on the control file, and the engine follows its output over the toolbox log WebSocket (`.../logs?follow=true`) instead of polling, opening it again after a dropped connection; every connection replays the file from its start, and announcements are applied by file offset, so none is lost or repeated. The control file is read again at each turn end as the fallback. Every announcement goes through the same checks as on the local runtime, the port must be listening inside the sandbox, and the runner server port 4096 and Daytona's toolbox, web terminal, and recordings ports (2280, 22222, 33333) are reserved. The control session ends at cleanup. A runtime that reattaches to the sandbox mid-run keeps the control file, so earlier announcements replay and each is checked again.

Every sandbox carries the labels `dev.workbenches.managed`, `dev.workbenches.run`, and `dev.workbenches.scope`, matching E2B's metadata. The engine sends `autoStopInterval: 0` and `ttlMinutes` set to the lease (60 minutes by default). Inactivity auto-stop is off because a run owns its sandbox until cleanup, and the wall-clock TTL is the only bound that does not depend on the engine process: Daytona's documentation says it "destroys a sandbox after a fixed deadline regardless of state", counted from creation or from the last time it was set, so a sandbox whose host died is destroyed when the lease ends and needs no separate stop or delete. Daytona may cap the TTL at the organization's maximum sandbox lifespan. Cleanup terminates active commands, captures native session state when the transfer keeps it, and deletes the sandbox, retrying a failed delete four times with a growing delay. If it still cannot be deleted, cleanup fails with an error that names the sandbox id so it can be deleted by hand, and a later cleanup call tries again. A create request that times out or returns an unreadable reply deletes any sandbox carrying the run's labels before it fails.

An embedding host ends a Daytona run with `cleanup`, which deletes the sandbox, with `suspend(keepMinutes)`, which stops it and keeps it for a later `adopt`, or, after a run that announced a preview, with `linger(minutes)`, which removes the sandbox's credential files and leaves it running so the previews stay reachable; in every case the native session is copied out first so a fresh sandbox can resume it. The CLI always uses `cleanup`, and [Keeping a sandbox for a later run](REFERENCE.md#keeping-a-sandbox-for-a-later-run) and [Keeping previews reachable after a run](REFERENCE.md#keeping-previews-reachable-after-a-run) have the details.

Current limits:

- No interactive native authentication flow. `wb run` works with saved provider credentials or environment-backed model credentials.
- No outcome recovery. The CLI deletes a sandbox at cleanup even when outcome collection failed, and `wb outcome <run-id> --recover` has nothing to recover from. A linked CLI session resumed later gets a fresh sandbox. Only an embedding host can keep a sandbox with `suspend`.
- No cost estimate. Terminal run events report duration and resources with cost marked unavailable.
- The provider does not retry sandbox creation, command starts, or transfers, because those boundaries can have an ambiguous remote outcome. A failure is terminal for the run and cleanup is still attempted.

## Repository execution and GitHub authentication

`run --repo owner/repository` selects a GitHub input independently of the package source and caller workspace. `--ref` defaults to the repository's default branch. Before runtime preparation, the engine resolves an immutable commit and tree, stores their non-secret provenance on the session, run, and worker request, and checks out that commit under `files/repositories/<session_id>/repository`. The recorded caller workspace remains the discovery scope, not a transfer source or apply destination. Repository mode rejects named host bindings and host Docker access.

Resolution and checkout use inherited `GH_TOKEN`, `GITHUB_TOKEN`, or the GitHub CLI's existing login. Authenticated host Git runs only against fresh engine-generated metadata, with credential helpers, hooks, filesystem monitors, global configuration, and redirect following disabled. The engine does not put the token in Git arguments, persisted configuration, normalized events, or package metadata. A new repository run receives `GH_TOKEN` in the runner's process environment. Git uses `gh auth git-credential` as its HTTPS credential helper. The same credential resolves the commit author's GitHub no-reply identity; the engine does not invent a shared account or use the caller's unrelated Git configuration. The checkout has a normal `origin` remote. Docker and E2B stage writable Git metadata separately from the engine's checkout. E2B captures that metadata as resumable native state. Local execution can access host credentials independently and is not a security sandbox. Older sessions retain their recorded authentication choice when resumed.

Collected remote workspace changes are applied only to this managed checkout. Pending results from earlier attempts are recovered before a continuation takes its baseline. Missing checkout provenance, missing history, or conflicts fail closed rather than replacing session edits or synchronizing the caller project. The original pinned commit remains stable across continuations.

`--repo` enables ordinary authenticated `git` and `gh` use in the runner. It is not a restricted PR capability: the token keeps its actual GitHub scopes. The agent may commit, push, create or update a PR, inspect CI, or perform other operations permitted by that token. The user should supply an appropriately scoped token. Workbench does not provide a GitHub-specific agent tool, proxy commands through the engine, or publish a PR automatically when execution ends. The agent must verify remote operations before reporting success.

The normal outcome contract remains separate from GitHub activity. A confirmed PR URL may be saved as a `pull_request` outcome link. A saved link alone does not create, update, or authorize a PR. Events `repository.preparing` and `repository.ready` carry repository identity and the pinned revision. CLI results report saved outcomes; a completed run does not imply that the agent created a PR. Agents may continue the native session through `send` or a task-bearing `resume`.

## Session, run, and turn boundaries

A Workbench session is the stable user-facing identity for work with one locked Workbench, runner, model, and workspace. A run is one execution attempt inside that session. The first run and session share an ID; resuming creates a new internal run while preserving the session ID. An optional user-defined name is presentation metadata only. It never replaces the stable ID in automation, provenance, control messages, or native runner mappings.

A run may contain multiple turns. `turn.completed` means the runner completed one response and may accept another input; it does not terminate the run.

A turn that ends with `reason: "length"` hit the model's output limit, so its final tool call did not run. Runners report every provider's spelling of that limit as `length`. A run with no person attached gets one recovery turn, whose `turn.started` carries `recovery: "length"`, asking the agent to continue in smaller writes. A run whose latest turn still ends on `length` when it closes reports `run.failed` with `code: "output_truncated"`, a partial outcome, and exit code 1, never `run.completed`.

The host decides how long the session lives:

- A one-shot client closes after the first completed turn.
- A streaming client renders events while waiting for that turn.
- A supervising agent keeps the session open and sends additional inputs.
- A detached client transfers ownership of the same session to a background host and exits without cancelling it.

`close()` ends the session gracefully. `cancelTurn()` requests cancellation of the active turn while preserving the host process when the native interface allows it.

## Runner session

Every runner adapter exposes the same host-facing control surface:

```ts
interface RunnerPromptInput {
    text: string;
    images?: Array<{
        data: string;
        mimeType: string;
        name?: string;
    }>;
}

interface RunnerSession {
    id?: string;
    prompt(input: string | RunnerPromptInput): Promise<RunnerTurnResult>;
    steer?(input: string | RunnerPromptInput): Promise<void>;
    followUp?(input: string | RunnerPromptInput): Promise<void>;
    cancelTurn(): Promise<void>;
    close(): Promise<void>;
}
```

`steer()` changes an active turn through the runner's native steering operation and must never silently become a later follow-up. The Workbench host owns a FIFO follow-up queue so ordering does not depend on runner-specific behavior. Image data is translated into the runner's native input but never copied into normalized events. The manifest does not declare runner features. Adapter declarations and runtime negotiation determine what is possible.

Input lifecycle events distinguish admission from consumption. `input.accepted` means the host accepted the control request. `input.queued` means the input is waiting inside the host or runner. `input.delivered` means it left that queue for the runner's active execution path. An adapter can delay delivery until it sees native evidence of consumption, such as the runner starting that input or creating a reply parented by it. A client can therefore keep steering visibly queued without adding it to the conversation early.

Clients control a stored run through `RunHandle`. A handle follows the durable event stream, resolves the terminal result, sends idle-turn input, steers an active turn, queues follow-up input, cancels a turn, answers permission requests and questions, and closes or cancels the run. The handle writes transient requests to a private run-scoped control inbox. Persisted receipts and normalized input lifecycle events contain request IDs and dispositions, never prompt, image, or raw question-answer contents. Runner output can still reference an answer after receiving it.

## Resumable multi-turn sessions

The CLI exposes the same stored control protocol through `send`, `wait`, and `answer`. `send` is idle-only unless the caller explicitly selects active-turn steering or a queued follow-up. A closed resumable session can start a linked execution through an ordinary send. Accepted receipts expose correlation IDs and an event cursor, not proof that the runner has consumed queued input.

Observation resolves a session ID to its latest run, but a linked run ID to that exact execution. `wait --run` explicitly selects an exact run, including the first run whose ID is shared with the session. Event cursors are run-scoped; use the receipt's run ID with `--run --after` to observe a submitted input.

`wait` is a read-only observer. It returns the first completed turn after its cursor, an idle boundary, terminal execution, or pending native input request. Without a cursor, observation starts at the beginning of that run. A `turn_completed` snapshot preserves that turn's final response, usage, outcome, and boundary sequence even when queued work starts immediately. It does not claim execution or runtime cleanup has finished. Repeat with `--after` set to the returned sequence to observe subsequent boundaries or terminal completion. `usage` is labelled `kind: delta` and counts usage events strictly after `--after` through the returned `sequence`. `usage_total`, labelled `kind: total`, counts the run's usage through that same sequence, across all turns. Advance the cursor to the returned sequence before summing another wait's `usage`; observing the same cursor again repeats the same interval. A cursor at the final sequence returns zero for previously reported usage fields. Costs are provider-reported model costs, not a billing reconciliation or runtime infrastructure charges.

Terminal state and currently pending requests remain visible. Terminal snapshots drain the durable event tail before reporting final response, usage, and outcome. Waiting does not attach an audience, restart an execution, or initiate authentication. Timeouts and interruptions stop observation only. `answer` validates a pending request's offered scope and submits the existing transient control message. Raw decisions and answers are not retained in receipts or normalized request-resolution events. A runner can withdraw a pending permission or question it no longer needs, for example when a turn is interrupted. The host records a withdrawn permission as `input.rejected` and a withdrawn question as `question.rejected`, each with `code: "request_withdrawn"`; the request stops being pending, and a later answer is rejected as no longer active.

Native continuation refreshes current attempt facts alongside the first resumed input without changing the stored user task, through the runner's own channel described under [Reference runner adapters](#reference-runner-adapters). Stable package instructions remain in native system context; no credential values are included in either channel.

Every execution has one stable Workbench session ID. Runners with native session support use the same background session engine for foreground and detached commands in local, Docker, and E2B runtimes. The first execution owns the stable ID. A later continuation either joins its active run or creates a new internal run linked to the same session after the previous run closes. The session index records only the locked Workbench identity, runner, model, runtime, workspace bindings, native session identifier, and latest run. Native runner state remains authoritative and is stored under the session's private native-state directory. Docker mounts that directory read-write into each new container for native resume. E2B copies it into each fresh sandbox and synchronizes it back during orderly cleanup. Authentication is separate from conversation state: native login stays with the runner on local or Docker, while provider keys are resolved anew for each invocation. The reference CLI uses keys only on E2B and Daytona. Neither provider reconstructs context from the normalized event stream.

`wb resume <session-or-run-id>` uses the exact Workbench package and workspace recorded by the session. It requires new input, then joins an active run or starts a linked run from saved native context; `--detach` leaves it in the background. `wb send` is the direct agent control for idle input, steering, and queued follow-ups. A resume is rejected if the package no longer matches the recorded Workbench name, version, runner, model, or workspace, or if the original runner never reached a resumable state. A Workbench that declares host Docker engine access requires a new explicit `--allow-host-docker` authorization on resume.

`wb attach` is observation only. It follows the latest normalized event stream without keeping the runner alive or becoming a controlling client. If an observer exits while a turn is active, the turn and all accepted follow-ups finish before the unattended worker closes. The stable session and native runner context remain available afterward. Retained events provide replay for callers, but they are never sent back to the model. The runner's native session state remains the resume boundary.

## Canonical events

Events are ordered by a monotonically increasing `sequence` within one run and carry execution protocol version `0`.

The catalog has 33 event types, matching the JSON Schema:

```text
run.started       run.ready
repository.preparing  repository.ready  repository.checks
delivery.started  delivery.completed  delivery.failed
authentication.requested  authentication.completed
turn.started      turn.completed
output.text
tool.started      tool.completed
file.changed
plan.updated
input.requested   input.accepted
input.queued      input.delivered      input.rejected
question.requested    question.answered    question.rejected
usage.updated
outcome.available     outcome.failed
preview.available
run.completed     run.failed     run.cancelled
runner.event
```

`repository.preparing` and `repository.ready` report checkout preparation. `repository.checks` and `delivery.*` are reserved in protocol 0; the reference engine does not emit them. `authentication.*` events report an in-run runner authorization flow. `outcome.failed` reports that outcome collection failed.

Adapters should translate events when the meaning is known and emit a minimal `runner.event` marker for unrecognized runner-native data. Portable Workbench events do not copy arbitrary native payloads: those can contain reasoning material, credentials, provider metadata, or complete tool results. Embedding session hosts can opt into separate, redacted tool records through `RunnerSessionHost.recordTool(record)`. There is no CLI flag, environment variable, or manifest key. Without the method, adapters construct no tool recorder or redactor, retain no additional content, and emit the same portable events.

Each `RunnerToolRecord` describes one finished tool call: `id` (the same ID as its portable tool lifecycle), `name`, `failed`, and, when the native stream reports them, `input`, `output`, `exit_code`, `duration_ms`, `finished_at` (ISO timestamp), `native_session_id` for a child, and `runner_truncated: true` when the runner explicitly shortened its output. Missing native fields are absent, not inferred from command text, an error message, or wall-clock observation. OpenCode supplies its native tool start/end times and exit metadata. Claude Code supplies tool-result timestamps, per-tool duration when present, and the native `agent_id` for child activity; its shell result does not report an exit code. Pi 0.84.3 supplies neither timing nor child-session IDs; Pi 1.5.0 additionally supplies `durationMs` and a shell command's exit code. Pi has no native permission-denial stream. Records include native shell, file read/edit, and MCP tool results, including failures and denied calls where reported. A cancelled call without a finished native result has no record.

`input` and `output` are text: plain strings remain strings, and structured values become JSON text with keys and values redacted. Claude Code output includes both model-facing result content and the structured result when supplied; Pi includes its result content and details. Each field is limited to 256 KiB of UTF-8 text, preserving complete code points at its beginning and end with a shortening marker between them. A shortened field has `input_original_bytes` or `output_original_bytes`, the original textual byte length before redaction and shortening. Embedded images, audio, documents, and binary blobs are replaced by type and decoded byte size when bytes are present; referenced files are never opened to recover their contents or sizes. A shortened JSON representation need not remain valid JSON. The runner's own truncation is separate from this limit; records cannot recover output the runner already omitted.

Before delivery, the recorder redacts the exact values, at least eight characters long, of the credentials the engine supplied to the run, including their JSON-escaped forms: every variable the Workbench declares in `env`, any other variable whose name or value looks like a credential, and the injected credential file. Ordinary variables such as the workspace path stay readable. It then applies the credential patterns in `src/runners/redaction.ts`. It reuses the worker outcome exact-value redactor without changing worker behavior. Injected native credential files are read only for the redaction set, never for recovering tool calls; if that set cannot be loaded safely, recording is disabled rather than failing the session. Pattern matching is a safeguard, not a guarantee: short secrets, transformed or encoded secrets, unknown credential formats, and credentials managed privately by a runner that the engine never supplied can survive. Hosts must treat records as sensitive, limit access and retention, and apply any additional redaction their own context requires.

The same live native event feeds portable normalization and recording. Context compaction does not reset tool correlation. No session file is read for diagnostics, no native event stream is parsed a second time, and transcript catch-up or process replay does not backfill records. Records never include model reasoning or conversation messages. Delivery is best effort, scheduled independently for each completed call: synchronous throws and rejected promises are ignored, returned promises are not awaited, and a slow or never-resolving promise neither blocks the session nor holds up later callbacks or session close. The host must yield promptly: synchronous CPU work in a callback still blocks the shared JavaScript thread and cannot be preempted by the engine. Hosts own persistence and completion of their asynchronous work. The eval host keeps each attempt's records only in `EvalExecution.toolRecords`, beside `transcriptEvents`, without adding them to stored transcripts or results.

Tool lifecycle events include a stable call ID and native tool name. Adapters may also provide a safe display title, target, short description, duration, and normalized failure. These fields let clients show concrete activity such as a file read or search without persisting file contents or tool output in the portable event log.

A shell tool call's `target` is its command, scrubbed before it leaves the adapter: the values of environment assignments, secret-named flags, authorization headers, URL user information, and secret-named fields in headers, query strings, and form or JSON bodies are replaced with `[REDACTED]`, as are recognizable key formats and long opaque tokens that mix digits with both cases. Heredoc bodies become a line count, control characters are removed, and the command is bounded to 500 characters on one line. `exit_code` is the finished command's exit status when the runner's tool metadata reports one, which the OpenCode adapter passes through; the Claude Code and Pi adapters report only a failed status. Pattern scrubbing cannot recognize every credential, such as a short value in an unknown format passed as a bare argument, so a host that injects credentials should also redact their exact values before storing events.

`plan.updated` carries the agent's own plan whenever the runner adapter translates it, such as after a native todo tool call. Each event holds the whole list, never a diff: `items` (up to 50, each with `text` and a `status` of `pending`, `in_progress`, `completed`, or `cancelled`), plus `completed` and `total` counts, where `total` excludes cancelled items. Item text is model-authored, like `output.text`, and is sanitized and truncated the same way as tool titles. The plan can grow as the agent discovers work, so clients that draw progress from it should expect the total to change. Runners whose adapter does not translate a native plan emit no plan events.

Descendant sessions that a runner reports natively contribute their own usage deltas and tool activity to the owning run as native events arrive. Child activity includes `native_session_id`; child tool IDs are scoped to that session. A child reply or completion does not replace the parent's final response or complete its turn. Descendant permissions and questions use the same headless input controls. Waiting for an answer does not stop the adapter from receiving usage from other branches. Usage is reported at native step completion, not token by token; budget guards cannot account for unfinished provider requests in real time.

`usage.updated` may carry `cost_unknown: true` when a charge could not be read. A cost delta with no readable charge omits `cost_usd`; a partly readable charge includes the readable `cost_usd` and `cost_unknown: true` together. Every aggregate retains the marker: its numeric cost is a lower bound, never a complete total. Human output shows `cost unknown` without a positive readable cost, or `at least $0.12` for a positive lower bound. The marker persists across later known charges and turns. `wait` includes it in `usage_total` and in `usage` only when the unread charge falls after the requested cursor; local `ps --json` includes the run's `usage_total`. Status summaries and cloud observations preserve it too.

Claude Code's OpenRouter route emits one charge delta after its generation lookups finish, including unread charges restored from session progress. Cancelling pending lookups still drops them without a usage event. OpenCode and Pi mark usage with an omitted native cost as unknown. Their adapters cannot distinguish a native reported zero from a zero used by the runner for missing provider pricing, so a reported zero stays zero.

Exactly one of `run.completed`, `run.failed`, or `run.cancelled` terminates the event stream. The `result` promise resolves to the matching status.

`outcome.available` refers to a locally committed immutable result. It includes `outcome_id`, `completeness`, `application_state`, counts of `changesets`, `artifacts`, `links`, and `warnings`, and an optional `summary`. It carries no artifact bytes or raw tool result. A terminal execution may have a partial outcome without being successful. See [OUTCOMES.md](OUTCOMES.md).

`preview.available` reports a server the agent started and announced with `wbx preview <port> --name <name>`, a helper the engine writes for each run and puts first on the runner's `PATH`. It is an announcement, not a hosting service: the human renderer shows a local server's address (`Serving <name> at <url>`), and a host can build on the event, for example to show a remote server to the people a run is for. The helper checks its arguments and that the port listens on `127.0.0.1`, then records one line in an engine-owned control file outside the outbox; it never reaches the network or an API. The engine checks each announcement again: `name` matches `^[a-z0-9][a-z0-9-]{0,39}$`, `port` is an integer from 1024 to 65535 that the engine does not use itself (such as the runner's own server), a run has at most 8 previews, and the port must still be listening. An announcement that fails a check produces no event. Announcing a name again with a different port replaces its earlier preview and emits a new event; repeating the same name and port emits nothing. The data is `name`, `port`, `protocol` (`http`), and an optional `url`. On the local runtime `url` is the loopback address `http://127.0.0.1:<port>/`; a `url` is never signed or token-bearing. On Daytona the event has no `url`: the port is reached through a signed preview URL, which is a credential, so a host mints one on demand with `previewUrl` and the engine never logs or emits it. The local and Daytona runtimes offer the helper today. A preview is announced only while the run is active; on the local runtime nothing keeps the server running after the run ends, and on Daytona an embedding host may keep the sandbox running for a while with `linger`.

Remote runtimes may attach an `infrastructure` object to that terminal event. It contains provider duration, maximum lease, resource shape, and an estimated or unavailable USD cost. Model tokens and provider-reported model cost remain exclusive to `usage.updated`; clients must not combine the two fields silently.

The normative v0 JSON Schema is [`schemas/events/v0/workbench-event.schema.json`](../schemas/events/v0/workbench-event.schema.json).

## CLI output modes

One-shot execution is selected by a positional task or `--task`:

```sh
wb run project-core "Explain this repository"
wb run project-core --task "Explain this repository"
```

Manifest-declared environment bindings can come from the invoking process, a dotenv file passed with `--env-file`, or repeatable `--env NAME=value` arguments. Precedence is explicit override, then dotenv file, then inherited environment. File entries outside the manifest are ignored, while undeclared explicit overrides fail before runtime preparation. Bound values are invocation-only state: they are never added to stored run requests, metadata, or normalized events. Detached workers receive them through their private process environment rather than the durable run store.

Named workspace bindings come from repeatable `--workspace NAME=PATH` arguments. Paths are resolved and checked on the host before preparation. The binding is durable run metadata for detached execution; the engine exposes only the runtime-visible path as `WORKBENCH_WORKSPACE_<NAME>`. In the local runtime, access is a checked requirement rather than an enforceable isolation boundary. Container providers must enforce read-only bindings at the mount boundary.

The default renderer consumes canonical events and writes a human-readable live log. `--json` writes one complete canonical event per line as NDJSON (newline- delimited JSON). This is the portable integration boundary for hosts; it is not the selected runner's native JSON. `--final` buffers `output.text` events and writes only the final assistant response.

Human output uses a shared Workbench visual language for run identity, runtime readiness, optional integrations, tool lifecycle, file changes, assistant text, and terminal status. Assistant text renders the terminal-representable parts of CommonMark and GitHub Flavored Markdown: distinct heading levels, emphasis, strikethrough, nested and task lists, blockquotes, inline code, fenced code, links, horizontal rules, and aligned tables. Completed Markdown blocks render while later blocks are still streaming; an unfinished block is flushed at the next tool or turn boundary.

The renderer never tries to imitate a browser. It strips terminal control characters, turns raw HTML into text, and represents images by alt text without fetching them. Browser-only behavior such as collapsible details and portable rendering of images or typeset mathematics is unavailable. Syntax from non-GFM extensions, including definition lists, footnotes, abbreviations, math, and emoji shortcodes, is preserved as readable source text rather than claimed as rendered output. Active turns use a synchronous, marker-free preview so frequent runner deltas do not cause syntax-highlighting flicker; completed turns finalize the rendered Markdown.

Color is enabled automatically for an interactive stdout, can be forced with `--color`, and is disabled by `NO_COLOR` or `--no-color`. Assistant text wraps to the terminal width; fenced code preserves its content with hard wrapping for overlong lines. Paths beneath the target workspace render relative to that workspace. ANSI formatting never appears in JSON or final-only modes.

Stdout is reserved for the selected output contract. Human and final-mode errors go to stderr. Once a run has started, JSON mode reports failures as `run.failed` on stdout with a non-zero exit code. A failure before the run starts (argument errors, preflight, authentication, worker startup) prints `error: <message>` (a red `✗ <message>` on a colour terminal) on stderr, emits no events, and exits 1 or 3. `wb attach <id> --json` replays any stored `run.failed`.

## Background runs and session attachment

`wb run <ref> --task <task> --detach` creates a durable session and run, launches a background worker, and prints the stable `wb_...` session ID, or a JSON launch receipt with `--json`. `wb attach <id>` resolves the session's latest run, replays its persisted event stream, and follows new events. Without an ID, `wb attach` selects the most recent session in `WORKBENCH_HOME`.

Sessions, runs, and events are rows in `$WORKBENCH_HOME/wb.db`; see [Local storage](#local-storage). The worker consumes and deletes its private run request, while the original task text remains on the run for local history. Direct foreground runs use the same stored handle and event stream, so their history can also be attached after completion.

## Local storage

Every record is a row in one SQLite database, `$WORKBENCH_HOME/wb.db` (normally `~/.workbench/wb.db`). It holds sessions, runs, run requests, events, control requests and receipts, leases, run status, and repository receipts. The database runs in WAL mode with a busy timeout, foreign keys on, and `synchronous=NORMAL`. Its schema is a numbered, append-only list of SQL files (`NNNN_title.sql`) embedded in the binary. Each applied migration is recorded in the `__migrations` table with its name, the sha256 of its file, and the time. Each runs in its own transaction with its record. Workbench refuses to open a database written by a newer Workbench, one whose recorded migration differs from the file this binary ships, or one with a gap in its history. WAL does not work on network filesystems such as NFS, so `WORKBENCH_HOME` must be on a local disk.

Every set of bytes lives under `$WORKBENCH_HOME/files/`, referenced from a row:

| Path | Contents |
| --- | --- |
| `files/native/<session-id>/` | The runner's own state for the session. Its path is held on the session row. |
| `files/repositories/<session-id>/` | The managed `--repo` checkout (`repository/`) and its agent Git state (`agent-git/`). |
| `files/work/<run-id>/` | Live-run scratch, such as the `outbox/` the runner writes deliverables to. It is removed when the run ends. |

Frozen package snapshots are content addressed and stored once at `$WORKBENCH_HOME/packages/<digest>/`, shared by saved aliases and every session that captured the same bytes. A snapshot is removed when no saved Workbench and no session refers to it. Retained results stay in `outcomes/` and `blobs/`. Credentials and the other stores (`catalog.json`, `connections.json`, `profiles.json`, `preferences.json`) are separate files and are not part of the database.

Events keep a per-run `sequence` with a unique index on `(run_id, sequence)`, and a global insertion order. The `--json` stream, `wait --after`, and `attach` report the same sequence numbers as before. One event larger than 4 MiB serialized is stored with its `data` replaced by `{ "truncated": true, "original_bytes": <n>, "limit_bytes": 4194304 }`, keeping its envelope and sequence.

Processes coordinate through the database. A control request is claimed by one atomic update, so no two receivers hold it. Leases are rows with an owner process and a token; a lease is taken over only when its owner process is gone, and a live holder keeps it however long it holds it. Readers keep their poll interval but compare SQLite's change counter between polls and read nothing when no process has written.

Earlier versions kept sessions and runs as files under `sessions/` and `runs/`. This version never reads, moves, or deletes them. The first time `wb ps`, `wb run`, or `wb attach` runs against a home that still has either directory, it prints one line to standard error saying those sessions are not shown, and records that in the database. While a worker started by an earlier version is still alive, new runs are refused until it finishes. A recorded pid counts while the process is alive and its command line is an earlier worker for the same run, or cannot be read; the refusal names the `run.json` to remove if the worker is gone.

Attach is read-only and never starts model work. `wb ps` lists active sessions and completed sessions with resumable native context; `wb ps --all` also includes terminal one-shot history. `wb kill <id>` cooperatively cancels the active run in the named session. The worker observes a private cancellation request, terminates the runner child, emits `run.cancelled`, and then marks the durable run cancelled. Session metadata and native resumable context remain available.

## Retention and cleanup

`wb clean` previews deletion and never removes data unless `--apply` is passed. Its default cutoff is 30 days and can be changed with durations such as `12h`, `7d`, or `4w`. `--json` emits one versioned report with the policy, eligible resources, protected resources, reconciled runs, byte counts, and applied result. Previewing may repair stale nonterminal metadata as described below.

The default policy may select:

- A terminal session that never reached native resumable state.
- A terminal run that has no session record.
- An old historical run that is not the latest run of a non-repository session.
- A managed Docker container whose scoped run is terminal or no longer exists.
- A managed E2B sandbox whose scoped run is terminal or no longer exists.

Active runs are never eligible. A session with native resumable state protects its session record, files, and latest run even after the cutoff. Repository sessions retain all linked attempt history for cumulative change composition until their session is removed. Removing resumable state requires both `--include-sessions` and `--apply`. Images, build caches, E2B templates, saved Workbench packages, login places, and unrelated Docker containers or E2B sandboxes are outside this cleanup contract.

Before cleanup, nonterminal records are reconciled against their worker process. A missing worker produces one `run.failed` event and one terminal metadata transition. Reconciliation is serialized per run so concurrent `ps`, `attach`, or cleanup processes cannot create duplicate terminal events. Cleanup then rechecks every candidate under the session lease before deletion. A resource that became active or became the latest session run is left in place.

Pending E2B outcome recovery protects its original run, session history, and sandbox until explicit recovery or discard. Selected terminal runs carry their outcomes into deletion. Shared result blobs are reclaimed only after their final retained reference is removed, and active captures prevent unsafe collection. The result store enforces bounded admission before writes rather than silently evicting old outcomes to make room. See [OUTCOMES.md](OUTCOMES.md) for storage limits.

## Preflight boundary

Workers may also execute one server-assigned eval operation through the optional `run.start.eval` field. Its assignment, file and cleanup contracts are described in [Assigned eval operations](WORKERS.md). This does not change ordinary runs or the worker protocol number; the server must select a supporting `wb_version`.

No runner launch or model request may occur until runtime preflight succeeds. For local execution, checks run against the host environment. For Docker, E2B, or any future remote runtime, checks run inside the provisioned environment.

Preflight verifies at least:

- The selected runtime satisfies the Workbench requirements, and any it cannot verify are reported as unchecked.
- The selected runner is installed.
- Every declared CLI tool resolves inside the runtime.
- Required environment bindings exist.
- Instructions and skills were staged successfully.
- Eligible MCP configuration can be translated without exposing secret values.

The reference engine verifies tool presence only. An engine must not imply that presence also proves version compatibility or operational health.
