# Workbenches for Agents

A Workbench is a versioned, executable expert environment. It packages the instructions, model, runner, skills, tools, integrations, runtime, and authorization requirements needed to perform a particular class of work.

Use a Workbench when a project or tool publishes one that matches the task. Starting a general-purpose subagent and asking it to rediscover the same domain knowledge is slower, less reproducible, and usually consumes more model tokens.

A Workbench is not an agent, workflow, planner, DAG, or user interface. It is a portable expert execution package that a host can run directly or compose into a larger workflow.

## Use the engine

Do not use em dashes in product copy, documentation, or user-facing output.

The `wb` CLI is the reference Workbench engine. It reads and validates `workbench.yml`, prepares the selected runtime, verifies requirements, and translates the package into the selected runner's native interface.

Do not ask a model or runner to read `workbench.yml` and imitate it. That skips preflight, authorization handling, runtime preparation, skill installation, and the normalized execution protocol.

Check whether the CLI is installed:

```sh
wb --version
```

If installation is permitted, install the current macOS or Linux release:

```sh
curl -fsSL https://workbenches.dev/install.sh | sh
```

The installer verifies the published checksum, writes to `~/.local/bin` by default, creates both `workbench` and `wb`, and does not invoke `sudo` or edit shell startup files. In a sensitive environment, download and inspect `install.sh` before executing it.

## Find the right Workbench

Repositories publish Workbenches beneath `.workbenches/`. Discover them from a local repository, a GitHub URL, or an `owner/repository` slug:

```sh
wb list .
wb list /path/to/repository
wb list https://github.com/owner/repository
wb list owner/repository
```

Inspect a candidate before using it:

```sh
wb view owner/repository#core
wb view owner/repository#core --json
wb validate owner/repository#core
wb smoke owner/repository#core
```

`view` reports the package version, provenance, runner, model, runtime, tools, skills, MCPs, and authorization state without printing secret values. `validate` checks the manifest and package. `smoke` performs runtime and tool preflight and makes no model request. On E2B and Daytona it creates a billable sandbox, so it is not free there.

Remote inspection uses the GitHub API. It does not clone the repository or create a temporary checkout. Public repositories need no credential. Access to private repositories can use an existing `GITHUB_TOKEN` or `GH_TOKEN`.

## Save a reusable expert

Register a Workbench before running it. Remote packages are frozen; local directories remain live for each new session:

```sh
wb save publisher/core --as project-core
wb save https://github.com/owner/repository --name core --ref main --as project-git
wb save ./.workbenches/core --as project-local
wb list
wb view project-core
```

Bare `publisher/name` resolves only through the registry, never GitHub, to the latest release. `publisher/name@version` saves that exact version, such as a prerelease to try before it is released, and `wb upgrade` keeps it there. Git sources require a full HTTPS GitHub URL. `--name` selects a package and `--ref` selects a Git revision. Alias collisions require an explicit different `--as`; identical saves are idempotent. Local paths register their absolute package directory. A new run sees local edits, while every session owns frozen package bytes for resume. Existing frozen local registrations stay frozen until saved again.

workbenches.dev is an optional hosted service: `wb list --cloud` lists the connected organization's own Workbenches and its saves together, marked `own` or `saved`, with availability and the reason when unavailable. `--json` prints one array. `wb save --cloud publisher/name` saves another publisher's public Workbench under its original reference, following its latest public version, without downloading a package. Cloud saves accept no alias, version pin, or source options. `wb unsave --cloud publisher/name` or `wb unsave --cloud <save id>` removes the save, never the original or run history. These commands use the organization key from `wb login` and do not change local saves.

Remove an alias when it is no longer needed:

```sh
wb unsave project-core
```

Refresh saved remote snapshots deliberately. `upgrade` never updates local registrations; edit their source directly:

```sh
wb upgrade project-core
wb upgrade
```

Keep the engine itself current through its separate release lifecycle:

```sh
wb update --check
wb update
```

## Delegate work

For an agent delegating a bounded task, use a one-shot run and identify the target workspace explicitly:

```sh
wb run project-core \
  --dir /path/to/target-project \
  --task "Review the migration and report correctness risks" \
  --final
```

`run` accepts a saved alias only. The current directory is the target workspace unless `--dir` or `--repo` is provided. Neither option changes the package source.

workbenches.dev is an optional hosted service: `wb run --cloud org/name[@version] --task "Review the migration"` uses the organization key from `wb login`, with optional `--repo owner/name --ref main`, `--worker <slug>`, `--project <name or slug>`, and `--max-minutes <1..1440>`. Cloud runs refuse local paths, saved aliases, `--dir`, `--workspace`, and host environment/runtime overrides, while retaining human, `--json`, and `--final` output.

If `wb view` reports named workspace requirements, bind them explicitly with a repeatable `--workspace NAME=PATH` argument. Never guess sibling repository paths. The engine exposes each resolved location to the runner as `WORKBENCH_WORKSPACE_<NAME>` and rejects missing required bindings before model execution.

Choose the output contract based on the caller:

- Default output is a human-readable, colorized activity stream with rendered terminal Markdown.
- `--final` prints only the final assistant response and is usually the simplest delegation boundary for another agent.
- `--json` emits normalized Workbench events as NDJSON for programs that need tool lifecycle, file changes, usage, permissions, or terminal status.
- `--dry-run` resolves, preflights, and translates the request without launching the runner.

Do not parse the human renderer when `--json` provides a stable machine-facing stream. The JSON stream contains Workbench events, not raw runner or model provider payloads.

## Evaluate a Workbench

An eval is a set of cases packaged with a Workbench, with yes or no checks answered by scripts or by a judge model that uses the finished work. `wb eval <alias>` runs every case on every setup and names the winner: most correct first, then cheapest, then fastest. A win is marked early until enough cases prove it. Without `setups` it compares this version with the last release.

```sh
wb eval init .#core                                  # evals/eval.yml and one example case
wb validate .#core
wb eval project-core --calibrate --yes               # prove the checks on starting files and answers
wb eval project-core --dry-run                       # print the plan, spend nothing
wb eval project-core --trials 1 --max-cost 5 --yes
wb eval show --failures
wb eval open eval_... --case example --setup next    # restore an attempt's files
```

Evals cost money: show the person the plan and agree on the spend first. The optional `--max-cost` cap counts API spend by agents and the judge, and sign-ins count as zero. Repeat `--case` and `--setup` to run part of the grid. It runs locally or in Docker, never E2B or Daytona. `--json` prints one final document with the plan on stderr. `wb eval org/name@version --cloud` runs a pushed version on workbenches.dev instead.

Evals with `spec: 1` were removed in 1.13.0: `wb eval` refuses them, and the package still runs. Read [EVALS.md](EVALS.md) for the format, grading, isolation, and statistics.

## Run in the background

Every execution belongs to one stable Workbench session. Long-running work can continue without keeping the caller attached:

```sh
wb run project-core --dir /path/to/project \
  --task "Review every migration" --detach
```

The command prints a session ID such as `wb_...`. Use it to observe or stop the active run inside that session:

```sh
wb attach wb_...
wb attach wb_... --json
wb ps
wb ps --all
wb kill wb_...
```

`wb attach` observes or replays the session's latest run without starting new model work. `wb resume` starts a new run from saved native context when that session is resumable. Without an ID, `wb attach` selects the latest session. `wb kill` requires a session ID. `wb ps` shows active and resumable sessions; `wb ps --all` also includes terminal one-shot history. Runs persist their normalized events for replay.

For the optional workbenches.dev hosted service, `run --cloud --detach` immediately prints the cloud run ID; `attach --cloud wb_...` follows that run with the same output modes. `ps --cloud` lists active organization runs (`--all` includes finished runs), and `kill --cloud wb_...` submits cancellation.

`status --cloud` shows live progress for active organization runs and runs finished in the last 10 minutes, with human, `--line`, and `--json` output. It folds public events into the local summary shape without probing local processes. `resume --cloud` refuses continuation because the public API does not support continuing a cloud session yet.

`wb project list` and `wb project create <name>` manage organization projects on the optional hosted service using `wb login`; both accept `--json` and need no `--cloud` flag. Create a project before selecting it with `wb run --cloud --project <name or slug>`.

## Supervise multi-turn work

The calling agent owns multi-turn supervision through the session control commands:

```sh
wb run project-core --task "Review the migration" --detach --json
wb wait wb_... --timeout 120 --json
wb send wb_... "Check the rollback too" --json
wb send wb_... "Focus on data loss" --steer --json
wb send wb_... --task-file followup.txt --queue --json
wb answer wb_... request_id allow --json
```

`send` delivers only while idle, or starts a fresh continuation of a completed resumable session. An active turn rejects ordinary sends. `--steer` requires an active turn; `--queue` explicitly requests a FIFO follow-up. Input can come from text, `--task-file`, or explicit `--stdin`. Receipts contain an input ID and an `after_sequence` cursor for a subsequent `wait --after`.

Use a receipt's `run_id` with `wait --run --after` to keep its cursor on that execution. Session IDs select the latest run; linked run IDs select the exact run. `--run` also pins the first run, whose ID is shared with the session.

`wait` is read-only and prints one result with a turn's final response, usage, outcome ID, and pending input requests. It returns the first completed turn after the cursor, even when a queued follow-up starts immediately. `turn_completed` means that turn replied, not that execution or runtime cleanup finished. Repeat with `--after` set to the returned `sequence` to advance to the next boundary or terminal result. Without a cursor, observation starts at the beginning of that run. Exit codes are 0 for idle/turn_completed/completed, 1 for failure, 130 for cancellation or interruption, 2 for input needed, and 124 for timeout. Interrupting or timing out a wait does not cancel execution. Terminal executions and currently pending requests remain observable. `usage` is a delta strictly after `--after` through the returned sequence; `usage_total` is the cumulative run total at that sequence. Always advance the cursor before summing another wait's delta. Repeating the same cursor repeats its interval.

`wait --cloud wb_...` uses the optional workbenches.dev hosted service with the same result fields, cursor semantics, timeout, and exit codes. `send --cloud wb_...` supports text, files, stdin, steering, and queuing; its receipt retains `input_id` and `after_sequence` and adds `command_status` to distinguish API acceptance from runner delivery.

Only answer reported requests. `allow` grants permission once and `deny` rejects it. `allow_always` must be explicitly offered by the runner. A question accepts an offered label or free text when permitted; multiple questions use JSON string arrays, such as `[["First option"],["Second option"]]`, supplied as text, `--response-file`, or `--stdin`. `answer --reject` dismisses a question. A `needs_auth` request accepts `native` to start an offered native sign-in, its one-time code when `needs_code` is true, or `retry` to recheck keys. It expires after 30 minutes. Never answer with a provider key or password. `ps --json` includes pending request metadata.

`answer --cloud wb_... request_id allow` answers a permission or question through the optional hosted service, including file, stdin, and JSON string-array responses; `--reject` is not available for cloud runs yet. `outcome --cloud wb_...` lists returned files, `--export ./results` downloads them into a new directory, and `--diff` prints the run's repository patch.

`wb run <name>` requires a task through `--task`, `--task-file`, `--stdin`, or the positional task. `wb resume <id>` also requires new input; use `wb send` to continue an idle resumable session. Bare `wb` displays command help.

## Hosted MCP

Agents can use `mcp.workbenches.dev` for work on workbenches.dev. Self-hosted workers connect a machine to that service with `wb worker start`.

Worker sessions expire seven days after their last run ends and cannot be continued after that boundary. Workers automatically remove expired session data, native context, outcome blobs, and workspaces at startup and hourly, protecting active sessions and staying inside their own worker home. `wb worker status [--json]` reports the engine version, cached worker-home byte counts with their measurement time, and current free disk space without walking workspace trees.

## Authorization and safety

Workbench manifests declare environment variable names, never their values. Provide required values through inherited environment, `--env-file`, or repeatable `--env NAME=value` flags. An unset required value fails preflight. An optional MCP whose environment is unavailable is disabled for that run. Prefer `--env-file` or inherited environment for secrets because command-line values may be retained in shell history.

Never write credentials into `workbench.yml`, task text, saved package metadata, or command output. Do not bypass a failed preflight by invoking the runner directly. Report the missing runner, tool, runtime, or environment binding so it can be fixed before model tokens are spent.

Authentication has two kinds: native runner sign-in and provider keys. Without `--auth`, a run first tries an existing native sign-in in its runtime, then keys in model-maker, OpenRouter, declared-route order, restricted to the manifest's routes. An inherited key wins over a saved key. `--auth native` requires native sign-in; `--auth <provider>` requires that provider's key. Neither falls back or changes the package. `wb auth key <provider>` saves or removes a private model-provider key, `wb auth status [alias]` explains availability without values, and `wb auth signin <runner>` starts native sign-in ahead of a task. E2B and Daytona provisioning keys come from `E2B_API_KEY` or `DAYTONA_API_KEY`, or `wb auth key e2b|daytona`, and stay on the host.

Workbench can open authentication only through a runner's documented command-line operation. Never inject a login command or simulated user input into an interactive runner conversation. Workbench owns one login folder per person per machine, and local, Docker, and worker runs on the machine share it, so one sign-in per runner serves them all; Claude Code on a Mac keeps a second login for Docker runs. A run never reads the person's own runner login. The reference CLI uses keys only on E2B and Daytona; native sign-in there is a feature of the optional workbenches.dev service. Workers use the starting member's own folder for runner logins and resolve auth where the runner runs. Workers never save model keys; organization secrets arrive as run environment. Only the selected provider key, declared environment, engine bindings, and runtime-appropriate process basics reach the runner. See `docs/EXECUTION.md` for runner capabilities.

A Workbench run has the same ability to inspect or change the target workspace that its selected runner and runtime provide. Treat it as code execution, review the package and requested task, and respect the user's authorization boundaries.

A `docker.engine.mode: host` declaration is a request for effective administrative access to the host Docker daemon. Never infer authorization from the Docker CLI being installed or a socket being present. A human or trusted host must opt in for that invocation with `--allow-host-docker` after reviewing the Workbench and task.

## Workbench or generic subagent?

Prefer a Workbench when:

- The relevant project or platform publishes one for the task.
- Correct work depends on maintainer conventions, specialized tools, skills, or integrations.
- The task benefits from a tested model and runner combination.
- Deterministic preflight and a reproducible environment matter.
- The caller needs normalized events across different runners.

Prefer a generic subagent when no relevant Workbench exists and the work is a general, independent task that does not require packaged expertise or runtime requirements.

A Workbench can itself be the execution unit delegated by an orchestrator. The orchestrator still owns task decomposition, dependencies, retries, review, and presentation; the Workbench owns expert preparation and execution.

## Author a repository Workbench

From a repository root, scaffold `.workbenches/<name>`:

```sh
wb init core
wb init migrations --runner opencode \
  --model openai/gpt-5.6-terra
```

Edit the generated manifest and instructions, add focused skills when useful, then verify the package:

```sh
wb validate .#core
wb smoke .#core
```

Keep Workbenches focused on expert preparation. Do not encode product workflows, approval graphs, or user-interface behavior into the package.

For a Docker Workbench, either keep a portable Dockerfile inside the package or publish a prebuilt image. Build the image under any local name and let the CLI export it, reuse existing registry blobs, and upload missing blobs in bounded chunks:

```sh
wb login
docker build -t project-core-local .
wb push .#project-core --org example
wb image push project-core-local example/project-core@0.4.0
```

The corresponding manifest declaration is:

```yaml
spec: 1
runtimes:
  docker:
    image: images.workbenches.dev/example/project-core:0.4.0
```

Declare the image in the package before `wb push`, then push the version before its image. Each Workbench owns `images.workbenches.dev/org/name`; replace every version character outside `[A-Za-z0-9._-]` with `_` for its tag (`1.0.0+build.7` becomes `1.0.0_build.7`). A stored version's image can be pushed once. A version may reference only its own Workbench's registry repository, using its own tag or an earlier version's tag. Registry refusals are printed unchanged. `wb image push` uses the organization in `org/name@version`; `--org`, when given, must match it.

Use `wb image login [--org <slug>] [--client <executable>]` when a standard OCI client needs explicit registry credentials. `--client` names the OCI client (default `docker`). Direct client pushes are subject to the registry edge's per-request body limit, so use `wb image push` for images with large layers.

## Publish to the registry

Registry commands act as one connected organization at a time:

```sh
wb login --org example     # browser approval; connects one organization
wb whoami                  # default organization and key expiry
wb org list                # connected organizations
wb org use example         # change the default organization
wb push .#core             # store example/core@<version>, internal
wb image push core-local example/core@0.4.0 # push the stored version's image once
wb publish example/core    # submit the newest stored release for public review
wb unpublish example/core  # make a public workbench internal again
wb withdraw example/core   # withdraw its open review submission
wb delete example/core     # preview irreversible deletion of every version
wb delete example/core@0.4.0 --yes # delete one version and its unused image
wb delete example/core --yes # delete the Workbench, every version, and its images
```

`wb push` stores an immutable internal version, visible only to the organization's members and keys, even when the workbench is already public; each push needs a higher manifest version. `wb publish org/name` submits the newest stored release for public review and is the only act that can make a version public. Push first: publish never uploads a package. `--version` names that release exactly and fails if a newer one exists. The registry refuses older releases, prereleases, withdrawn versions, and versions whose image is not ready yet. The organization runs a new release by name as soon as it is pushed; everyone else keeps a public workbench's approved version until a newer one is approved. `wb unpublish` makes it internal again. `wb push` uses the default organization unless `--org <slug>` names another; `wb publish` and `wb unpublish` use the organization in `org/name`.

`wb withdraw org/name` withdraws that Workbench's `pending` or `changes_requested` review submission. It fails with a clear message when none is open. It uses the organization in `org/name`; `--org`, when given, must match it.

`wb delete org/name` and `wb delete org/name@version` make no HTTP requests without `--yes` and only describe the irreversible deletion. With `--yes`, `org/name` deletes the Workbench, every version, and its registry images. `org/name@version` lists stored versions to find the exact id, then deletes only that version; its image is deleted unless a later version uses it. The registry refuses version deletion while a run of it is unfinished, when it is the current public version, or when it is the only version. Whole-Workbench deletion is refused while any run of it is unfinished. The CLI prints 409 messages unchanged. The organization comes from the reference; `--org`, when given, must match it, including for previews.

Authoring needs no workbenches.dev account. Use `wb init`, edit the source package with your own agent, then run `wb validate` and `wb smoke`.

## Current reference-engine support

The current reference engine supports spec 0 and spec 1 manifests (spec 1 is the standard; spec 0 is frozen legacy) plus OpenCode, Pi, and Claude Code runners. Local, Docker, and E2B execution support one-shot, detached, and multi-turn sessions with native context resume. Docker and E2B support image preparation and runtime smoke checks. On Daytona the engine runs one-shot, detached, and resumed sessions in fresh sandboxes from the declared published image, with stored provider keys or inherited provider variables, without an interactive native sign-in flow or CLI sandbox recovery. Daytona provides stop, start, pause, archive, and recover operations; the reference CLI does not use them to preserve or recover sandboxes. Runners have different native capabilities, listed in the runner capability table in `docs/EXECUTION.md`, which must be reported honestly rather than hidden behind a fallback. Other runners and runtimes remain part of the standard's extensible design.

The Workbench author locks its runner, model policy, provider routes, and native runner configuration. Consumers select authentication for each invocation with `--auth` when needed. Never place credential values in a manifest, saved run, dry-run output, or normalized event.

For normative package semantics, read `SPEC.md`. For the normalized run and event contract, read `docs/EXECUTION.md`.
