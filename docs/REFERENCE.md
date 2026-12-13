<p align="center">
  <img src="../assets/brand/workbench-mark-woodcut.png" alt="Workbench" width="220">
</p>

# Workbench reference

[![CI](https://github.com/pompeii-labs/workbenches/actions/workflows/ci.yml/badge.svg)](https://github.com/pompeii-labs/workbenches/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/pompeii-labs/workbenches)](https://github.com/pompeii-labs/workbenches/releases)

This is the complete reference for the Workbench CLI and execution model. For the shortest path from install to a useful run, start with the [project README](../README.md).

A model is capable. A Workbench makes it prepared.

General-purpose agents pay a knowledge ramp-up cost every time they enter an unfamiliar project. They spend time and model tokens rediscovering architecture, conventions, tooling, and operating procedures that maintainers already know. A Workbench packages that expertise once, so every compatible run begins prepared.

Workbenches package the expertise, runner, model, tools, skills, integrations, runtime, and authorization requirements needed to perform a specific class of work. They give maintainers a portable way to publish not only documentation, but an executable expert environment for their project.

A maintainer publishes the package alongside the project:

```text
.workbenches/
  core/
    workbench.yml
    instructions.md
    skills/
```

Any compatible host can then resolve the package, verify its requirements, and translate it into the selected runner's native interface.

Workbench is not another agent framework. The standard does not define a DAG, task planner, chat product, or orchestration system. It defines the versioned, portable package that prepares an AI to do the work. Products can build their own workflows and interfaces around that package.

## What a Workbench contains

A Workbench can declare:

- Maintainer-authored instructions
- A runner and model selected for the work
- Portable, on-demand skills
- Required CLI tools
- Remote MCP integrations
- Environment-variable requirements without embedded secret values
- Explicit named workspace requirements for multi-repository work
- Environment requirements (OS, architecture, CPU, memory, disk, GPU)
- The runtimes it supports (local, Docker, E2B, Daytona) and, where a runtime needs one, an image

The manifest is intentionally small:

```yaml
spec: 1
version: 0.1.0

name: migrations
description: Design, review, and safely apply project migrations.

runner: opencode
model:
  id: openai/gpt-5.6-terra

instructions: ./instructions.md
skills:
  - ./skills/migrations

tools:
  - cargo
  - dbctl

mcps:
  - name: database
    transport: http
    url: https://api.example.com/mcp
    headers:
      Authorization: Bearer ${DATABASE_API_TOKEN}

env:
  DATABASE_API_TOKEN:
    required: false

workspaces:
  api:
    required: true
    access: read-write

requirements:
  os: [linux, macos]

runtimes:
  local: {}
```

Spec 1 is the standard. Spec 0, with its single `runtime` field, is frozen legacy that engines still read. See [Requirements and runtimes](#requirements-and-runtimes).

The Workbench engine reads this file. The selected runner does not. The engine validates and resolves the package, prepares the runtime, verifies its declared requirements before model execution, and translates the canonical Workbench into the runner's native configuration.

## Reference CLI

This repository contains `workbench`, also available as `wb`: the TypeScript reference engine and command-line client for the standard.

The spec 0 and spec 1 manifests, the OpenCode, Pi, and Claude Code adapters, and local, Docker, E2B, and Daytona runtimes for one-shot, detached, and multi-turn execution are implemented. The [runner capability table](EXECUTION.md#reference-runner-adapters) lists what each runner supports. Other runners and remote runtime providers are not yet supported by the reference engine. See [Stability](#stability) for what the 1.0 CLI promises.

### Install

Install on macOS or Linux:

```sh
curl -fsSL https://workbenches.dev/install.sh | sh
```

Release binaries are available for arm64 and x64. To inspect the installer before running it:

```sh
curl -fsSLO https://workbenches.dev/install.sh
less install.sh
sh install.sh
rm install.sh
```

The installer verifies the release's published SHA-256 checksum, installs `workbench` to `$XDG_BIN_HOME` when set, else `~/.local/bin`, and creates the `wb` alias. It never invokes `sudo` or edits shell startup files. Use `--version` to install a specific release and `--bin-dir` to choose another destination.

`latest`, the default, is the newest stable release by version among the 100 newest GitHub release records, matching `wb update` on a stable build. Pass `--version` to pin any version, prereleases included.

### Author a Workbench

Scaffold a package with `wb init`. `--runtimes` takes a comma-separated list and writes the `runtimes` map in that order. It defaults to `local`. The `docker`, `e2b`, and `daytona` runtimes need `--image`; `daytona` is written with `class: linux` and that image:

```sh
wb init migrations --runtimes local,docker --image ghcr.io/example/migrations:0.1.0
```

Select a runner and model when scaffolding:

```sh
wb init core
wb init migrations --runner opencode --model openai/gpt-5.6-terra
```

Edit the generated files with your own agent, then verify the package. Authoring needs no workbenches.dev account:

```sh
wb validate .#migrations
wb smoke .#migrations
```

### Discover and save Workbenches

Local paths, GitHub URLs, and GitHub repository slugs are accepted:

```sh
wb list .
wb list /path/to/repository
wb list https://github.com/owner/repository
wb list owner/repository

wb validate owner/repository
wb smoke owner/repository
wb save publisher/core
wb save https://github.com/owner/repository --name core --ref main
wb save ./.workbenches/core --as project-local
```

Remote inspection uses the GitHub API and does not clone or create a temporary checkout. `save` saves remote package snapshots or registers a live absolute local package directory. Bare `publisher/name` means registry only, never GitHub, and saves the latest release. `publisher/name@version` saves that exact version, prereleases included, and `upgrade` keeps it at that version. Use `--name` for a source package selector, `--ref` for a Git revision, and `--as` for an explicit alias. The default alias is the manifest name. Identical saves are idempotent; collisions never overwrite and changed remotes require `upgrade`.

Saved packages can be inspected and managed without returning to their source:

```sh
wb list
wb view project-core
wb view project-core --json
wb unsave project-core
```

workbenches.dev is an optional hosted service: `wb list --cloud` lists the connected organization's own Workbenches and its saves in one listing, marked `own` or `saved`. Each entry reports availability and the reason when unavailable. `--json` prints one array of `{id, reference, kind, available, reason, version, sandboxed}`. An unavailable save keeps its public reference without exposing a private version. `id` is the Workbench ID for an own entry and the save ID for a saved entry.

`wb save --cloud publisher/name` resolves another publisher's public Workbench and saves its reference for the organization using the key from `wb login`. It follows the latest public version, makes no package copy, and accepts no alias, version pin, `--name`, `--ref`, or `--force`. Own Workbenches are already in the library. `wb unsave --cloud publisher/name` or `wb unsave --cloud <save id>` removes a save even when its original is unavailable, never the original or existing run history. Cloud operations leave local saves unchanged.

CLI releases and saved Workbench snapshots have separate lifecycles:

```sh
wb update --check
wb update
wb upgrade project-core
wb upgrade
```

`update` checks or replaces the installed Workbench CLI. `upgrade` refreshes one saved remote Workbench from its recorded source, or every saved remote when no alias is provided. An upgrade downloads and verifies the candidate package before it atomically repoints the saved alias. Existing snapshots remain unchanged if the upgrade fails.

### Evaluate a Workbench

Evals run on the author's own machine, locally or in Docker. `--runtime local|docker` selects a manifest-declared runtime; otherwise the first declared `local` or `docker` runtime is selected in manifest order. An undeclared selection gets the existing unknown-runtime error. Explicit E2B or Daytona selections, and packages without a supported runtime, fail with `EVAL_RUNTIME_UNSUPPORTED` before preparation, image pulls, agent calls, or judge calls.

`wb eval <alias>` measures packaged cases using `evals/eval.yml` (`spec: 1`). It defaults to three trials per case and arm, comparing the Workbench with its own plain model. The plan shows total agent runs and requires confirmation; automation supplies `--yes`. `--json` emits one final JSON document with the plan on stderr. Results are pinned and saved under an eval id in the Workbench data directory.

For `spec: 2`, missing repositories or commits fail before the plan. Agent session totals count every step. Repeat `--setup <name>` to select setups, always including the baseline. `--case`, `--trials`, `--parallel`, `--max-cost`, `--runtime`, environment flags, `--dry-run`, `--calibrate` and `--yes` apply; `--vs`, `--no-compare` and `--split` remain spec 1 only. See [spec 2 execution](../EVALS.md#spec-2-execution).

`wb eval init [package]` creates spec 2 `evals/eval.yml` with commented settings and `evals/cases/example/case.yml` with a prompt, a run check and a commented judge check. Setups are omitted for the default comparison with the last release. Use a local package directory or `.#name`; omitted input defaults to `.` like `wb validate`. Saved aliases and remote sources are refused. `init` takes precedence over a saved alias named `init`. Existing `evals/` is refused with `EVAL_INIT_EXISTS` and nothing written. The output lists created paths and guidance to edit and validate the package.

Spec 2 resolves setups and starting commits, proves cases, runs attempts in case/setup/trial order and grades each step with scripts then the judge. `--setup <name>` is repeatable; the baseline remains included. `--dry-run` prints the plan and exits without consent, proving or sessions, even without a terminal. With `--json` the plan is one document on stdout. Normal execution checkpoints one portable result after each ended attempt, then prints the verdict report, eval id and a copyable open command. JSON mode reserves stdout for that document and sends progress and location to stderr. Agent and judge API costs share the cap; unknown cost stops new attempts and names the call. Subscription estimates do not count. Started attempts finish grading, including the judge's second session. Prework breaks retry once, but work and grading do not; three identical consecutive prework failures stop that setup. Timeouts are graded. Ctrl+C cancels sessions, cleans up and saves a cancelled result. Spec 2 measurement exits 0 for any verdict, 1 for broken execution, 130 for cancellation. Calibration still caps each judge session and exits 1 for unresolved checks.

`wb eval show [id] [--case <name>] [--setup <name>] [--failures] [--json]` prints the newest or named report, or matching attempts with every answer, reason and evidence. `--failures` limits text to attempts with a required answer other than yes, or ungraded, broken or not-run attempts, with reasons and open commands. Spec 1 results lack finished-work archives. JSON prints the unchanged result. `wb eval open <id> --case <name> --setup <name> [--trial <n>] [--to <folder>]` restores the last finished step's workspace and handed-over files, printing the path and omitted entries. It runs nothing and requires a new or empty target. Unique case/setup selectors may be omitted; trial defaults to the first. Missing local work uses `EVAL_WORK_UNAVAILABLE`; an absent local attempt uses `EVAL_ATTEMPT_NOT_FOUND`, a nonempty local target `EVAL_TARGET_NOT_EMPTY`, and an unknown local eval `EVAL_NOT_FOUND`.

`wb eval org/name[@version] --cloud [--max-cost <USD>] [--yes] [--json]` runs a pushed version on workbenches.dev using `wb login`. An unversioned name selects the latest release. The CLI always asks the service for a dry-run plan first, then displays it and asks on a terminal. `--yes` is required without a terminal or with `--json`; starting without a cap in the plan or `--max-cost` is refused. `--dry-run` only prints the plan. Repeatable `--case` and `--setup`, plus `--trials`, `--parallel` and `--max-cost`, reach the service unchanged in meaning. Local paths, aliases and Git URLs are refused with a push command. `--runtime`, `--env`, `--env-file`, `--calibrate`, `--split`, `--vs` and comparison switches cannot be used with `--cloud`.

Cloud eval progress prints completed attempt counts and spend to stderr only when changed, identifying incomplete cost. Polling starts at three seconds and slows for long runs and connection retries. Connection errors never cancel the eval; after bounded retries the CLI reports the request error and `wb eval show <id>`. Ctrl-C exits 130, stops watching and leaves the eval running, with `show` and `cancel` commands. Completion prints the shared local spec 2 report, including stopped and incomplete state, and uses local measurement exit codes. JSON is one unchanged final server eval object, not an event stream; plan and progress stay on stderr.

`wb eval show wbe_...` reads progress and finished attempts without waiting. `wb eval open wbe_...` downloads work and uses the existing archive reader, with the same selectors, first-trial default and new-or-empty target rule; ambiguous matches are refused. Failed downloads and refused archives leave no partial restoration. Signed links are never printed. Omitted-file metadata is unavailable, reported as `Left out: not reported by workbenches.dev`. `wb eval cancel wbe_...` requests cancellation. These operations route by ID, not `--cloud`. `show` without an ID stays local, `rm` refuses cloud IDs and `cancel` refuses local IDs. Results stay in their original location unless explicitly opened.

`wb eval rm <id>` and `wb eval rm --older-than 30d` list eval ids and byte sizes before terminal confirmation, requiring `--yes` without a terminal. They delete the document and saved records. Spec 1 results can be shown and removed, but cannot restore finished work, full replies or judge evidence that spec 1 did not keep. History operations take these names by default; a run flag such as `--dry-run`, `--trials` or `--yes` without an id or age runs a saved alias named show, open or rm.

`--env-file <path>` loads declared and provider environment bindings from a dotenv file; repeatable `--env NAME=value` overrides those bindings, taking precedence over the file and inherited environment. These invocation-only values apply to all arms, every trial, and judge route resolution, never to checks or reports.

```sh
wb eval init .#core
wb validate .#core
```

For existing spec 1 packages:

```sh
wb eval project-core --yes
wb eval project-core --case add-greeting --case fix-total --trials 3 --parallel 2 --max-cost 5 --json --yes
wb eval project-core --vs deepseek/deepseek-v4-pro --vs qwen/qwen3.8 --yes
wb eval project-core --calibrate --yes
wb eval project-core --runtime docker --yes
```

`--case` and `--vs provider/model` are repeatable. `--vs` replaces configured comparison models; `--no-compare` disables plain arms and conflicts with `--vs`. The Workbench always runs. `--trials`, `--parallel`, `--max-cost`, `--runtime`, and `--split train|holdout|all` override `eval.yml` run settings. Defaults are 3 trials, parallelism 1, no cap, first declared local/Docker runtime, and all splits. The cap stops new trials once recorded cost reaches it; active trials may overshoot. Calibration checks references and fixtures without agent calls; rubric cases still call the judge. See [EVALS.md](../EVALS.md).

Each captured trial gets a color-free human transcript under the result directory's `transcripts/<case>/`, including recovery turns. Trial records include its relative `transcript` path, and Failures rows show the first failing trial's transcript. Infrastructure retries keep separate files. Judge calls are excluded. See [result layout](../EVALS.md#results-and-statistics).

Per-arm pass rates use 95% Wilson intervals. Each model comparison pairs case pass rates and uses a two-sided sign-flip permutation test, exact up to 20 differing cases and seeded Monte Carlo above that. Multiple p-values use Holm adjustment. Significance requires adjusted p below 0.05. The minimum differing case count is derived from the attainable p-value, six for one comparison. Reports show failures and notes for every arm. Calibration's plan lists checks, judge calls, and cap without agent trials.

Measurement exits 1 for unrecovered infrastructure failures, not a before-work failure whose retry graded the same case, arm, model, and trial number. Failed work and cap-stopped partial measurements otherwise exit 0. Calibration exits 0 only when every selected case passes; failed or cap-blocked calibration exits 1. Planning/execution errors and declining the plan exit 1, missing authentication/runtime credentials can exit 3, and SIGINT exits 130. See [eval execution](../EVALS.md#calibration-and-exit-codes).

### Run a task

workbenches.dev is an optional hosted service: `wb run --cloud org/name[@version] --task "Review this migration"` uses the organization key from `wb login`, with `--repo owner/name --ref main`, `--worker <slug>`, `--project <name or slug>`, and `--max-minutes <1..1440>` selecting cloud execution settings. Cloud runs refuse local paths, saved aliases, `--dir`, `--workspace`, and host environment/runtime overrides; `--detach` prints the run ID (with `--json`, the same receipt as a local detached run), while foreground output retains `--json`, `--final`, and the default human renderer.

`wb project list` lists organization projects on the optional hosted service; `wb project create <name>` creates one. Both use `wb login`, accept `--json`, and are always cloud commands, with no `--cloud` flag. JSON output is an array for `list` and one project object for `create`. Create the project before passing its name or slug with `--project`; starting a run does not create it.

Run a saved alias only. Local registrations read current package bytes for each new session; sessions retain their captured bytes for every resume. `--dir` and `--repo` select the workspace, not the package source. Pass a positional task or use `--task` for a one-shot run:

```sh
wb run project-core "Explain the storage architecture"
wb run project-core --task "Review this migration"
```

The default output is a colorized, terminal-safe Markdown stream normalized across runners. For integrations, `--json` emits the runner-neutral Workbench event protocol as NDJSON. `--final` emits only the final assistant response.

```sh
wb run project-core --task "Review this migration" --json
wb run project-core --task "Review this migration" --final
```

Bind manifest-declared environment values from a dotenv file or with repeatable per-run overrides:

```sh
wb smoke project-core --env-file .env.workbench
wb run project-core --task "Review this migration" --env-file .env.workbench
wb run project-core --task "Review this migration" \
  --env API_URL=https://api.example.com \
  --env API_TOKEN=secret
```

Explicit `--env` values take precedence over `--env-file`, which takes precedence over inherited process environment. Dotenv entries not declared by the Workbench are ignored; an undeclared explicit override is rejected as a likely typo, unless it is a provider key for an allowed route or the selected sandbox runtime's API key. Values are used only for that invocation and are not written to saved run metadata or normalized events. Prefer `--env-file` or inherited environment for secrets because command-line values may be retained in shell history.

### Work on a GitHub repository

Select a repository independently of the Workbench package or current directory:

```sh
wb run project-core --repo owner/project --task "Audit authentication"
wb run project-core --repo owner/project --ref main \
  --task "Add pagination and tests"
```

Repository access uses inherited `GH_TOKEN`, then `GITHUB_TOKEN`, or an existing `gh auth login`. No GitHub App, registry account, or hosted Workbench service is required. This authentication is separate from `wb connect`, which selects model provider connections. Private repositories require repository read access; PR creation also requires Contents and Pull requests write permissions. CI inspection requires Actions and Checks read permissions. Workflow changes may require additional GitHub permissions.

The engine resolves the selected ref to an exact commit and checks it out under the session's managed storage. It never uploads or synchronizes your current project. The current directory remains the session-discovery scope. Repository mode cannot be combined with `--dir`, named host workspace bindings, host Docker access, or `--dry-run`.

Workbench authors do not need to declare or install `git` or `gh`. For Docker and E2B repository runs, the engine builds a cached tooling layer on top of the Workbench image. On Daytona it installs `git` and `gh` in the sandbox (on Daytona, an image without `git` and `gh` needs a root user or passwordless `sudo`). The original image and package remain unchanged.

Repository runs pass `GH_TOKEN` into the runner and configure Git to use `gh` for HTTPS authentication. The engine resolves the authenticated GitHub account and configures commits with that account's GitHub no-reply identity, without exposing its private email. The agent can use ordinary `git` and `gh` commands to commit, push, open or update a PR, and inspect CI. There is no Workbench-specific GitHub tool or automatic PR publication when a turn ends. The token retains its actual GitHub permissions; repository mode is not a technical restriction to PR operations. Use a suitably scoped token. Docker and E2B do not mount your GitHub CLI configuration or SSH agent. A local run can still access credentials already available on the host; local execution is not a security sandbox.

`wait --json` includes repository provenance and any saved outcome. The target remains the current directory unless `--dir` or `--repo` is passed; `--ref` selects an optional repository base revision.

If the agent records a confirmed PR URL as a `pull_request` outcome link, it is available through the outcome result without another model turn or sandbox launch. CI remains an observed snapshot, not a live guarantee.

Resume retains the managed checkout and runner Git state. The agent decides when and whether to push, open a PR, update it, or take any other GitHub action allowed by the credential. Workbench never does those actions automatically.

The initial checkout is shallow. Submodules are preserved but not initialized, and Git LFS pointer files are not automatically downloaded. Branches, tags, and commits are accepted as the starting ref; the credential's actual permissions determine which later GitHub operations work. Requested attachments continue to use the normal returned-results contract; project edits remain workspace changes.

### Connect model and runtime providers

The Workbench author selects the runner, model, allowed provider routes, and native runner configuration. Those choices cannot be overridden when the Workbench runs. Connect a runner once for each runtime where you use it. The default flow is independent of saved Workbenches and starts with the execution boundary:

```sh
wb connect
# Model provider → runtime → harness → provider → authentication method → credential
# Or E2B or Daytona runtime → masked API-key prompt
wb run project-core --task "Review this migration"
```

The model-provider path saves the preferred route for that runner and runtime, puts the provider credential into the store that runtime reads, and then checks it. It ends with `Saved: <Provider> for <Runner> in <runtime>` for a stored entry, `Ready: ...` for an inherited or native login, or exactly what is missing and the one command that fixes it, exiting 3. The default belongs to the runner and runtime, not a Workbench, and compatible Workbenches reuse it. Each runtime reads a different store:

| Runtime | Credential store | How `wb connect` fills it | How it is checked |
| --- | --- | --- | --- |
| `local` | The runner's own sign-in on this machine | It does not; sign in with the runner (such as `opencode auth login` or `claude auth login`) or set the provider variable | With a Workbench, the runner itself lists the provider; otherwise only the provider variable counts |
| `docker` | A per-runner named volume mounted at `/workbench-credentials`, for a runner with a native credential file; none otherwise | A short-lived helper container from the Workbench image, with no network and a read-only root, receives the file on standard input. A runner without a credential file gets nothing written | The same inspection `wb smoke` runs, inside the container |
| `e2b` | `~/.workbench/runtime-credentials/e2b/<runner>/`, synced into each sandbox, for a runner with a native credential file; none otherwise | Written on the host, files `0600` in `0700` directories. A runner without a credential file gets nothing written and reads the provider variable | The entry exists on the host, or the provider variable is set; no sandbox is created, so the first run confirms it |
| `daytona` | `~/.workbench/runtime-credentials/daytona/<runner>/`, synced into each sandbox like the E2B store | Written on the host, files `0600` in `0700` directories | The entry exists on the host, or the provider variable is set; no sandbox is created, so the first run confirms it |

Readiness respects the chosen method: a provider variable holds an API key, so it counts as ready for an API-key or native method (it takes precedence for a run) but never for a subscription. The default is saved only once the route is ready; a connect that exits 3 or is cancelled leaves the previous default in place, and `--remove` drops the default when it pointed at the removed provider. Flags that would have no effect, such as `--stdin` with a subscription method or on `local`, are rejected before anything is read or written. A piped key must be the bare value: one trailing newline is removed, and whitespace or a `NAME=` prefix is rejected. Every API-key method (OpenRouter, Anthropic, an OpenAI API key, and the E2B and Daytona runtime keys) takes a pasted key: a hidden prompt in a terminal (`OpenRouter API key for Docker runs (input hidden)`), or `--stdin` otherwise. A subscription method runs the runner's command-line sign-in fresh against a private temporary data home, then keeps only that provider's entry. `wb connect` never reads another tool's credential files, so your own runner sign-in is neither read nor copied. Only the selected provider's entry is written, merged into the store beside existing entries. During connection setup, credential values are never printed, logged, passed in argv, or placed in a child process environment.

OpenCode, Pi, and Claude Code support saved provider API keys on Docker, E2B, and Daytona. Claude Code receives saved Anthropic, OpenRouter, and Vercel keys as provider variables, separately from subscription sign-ins. Connecting reports `Saved: ...` when an entry was read back, or `Ready: ...` for an inherited or native login. Docker confirms the entry with the runner; E2B and Daytona confirm it on the first run. Inherited provider variables override saved Claude Code keys.

```sh
wb connect my-expert --runtime docker
printf '%s' "$OPENROUTER_API_KEY" | wb connect --runtime e2b --harness opencode --provider openrouter --stdin
wb connect --runtime e2b --harness opencode --provider openrouter --remove
```

`--remove` with `--provider` deletes that provider's entry from that runtime's store and keeps the others. Docker writes and checks go through a Workbench image, so Docker needs a Workbench reference. API keys are stored in the runner's own documented credential format. A runner without a command-line sign-in cannot connect a subscription for another runtime; use an API-key method there. A runner without a native credential file has no store to write: `wb connect` checks readiness, advises what is missing, and stores nothing. Inherited provider variables and `--env-file` still take effect for a run, so a key passed with `--env-file` works for one run without connecting. Whether a stored entry or the provider variable wins is the runner's own rule, listed in the [runner capability table](EXECUTION.md#reference-runner-adapters).

OpenCode also runs Anthropic models on a Claude subscription through Claude Agent, its built-in provider that runs Claude Code. The method is `claude-subscription`, and `--connection claude-agent` selects it for one run. It needs OpenCode 2.2.3 or newer, so it is experimental. Claude Code keeps the login, so `wb connect` writes nothing for OpenCode and only checks that Claude Code reports a subscription in that runtime. It works on `local` and `docker`, and E2B and Daytona refuse it. [EXECUTION.md](EXECUTION.md#reference-runner-adapters) has the details.

The E2B runtime-provider path saves its host-only API key once, without starting a sandbox or incurring E2B usage:

```sh
wb connect --runtime e2b
wb connect --runtime e2b --status
```

The terminal prompt masks the key. For automation, pipe it explicitly with `wb connect --runtime e2b --stdin`; there is no key-valued command-line flag that could enter shell history. Remove the saved key with `wb connect --runtime e2b --remove`. The key is stored in `~/.workbench/runtime.secrets.json` with mode `0600`, separately from model credentials. An inherited `E2B_API_KEY` overrides the saved key for one process.

Daytona works the same way and keeps its own key in the same file:

```sh
wb connect --runtime daytona
wb connect --runtime daytona --status
wb connect --runtime daytona --stdin
wb connect --runtime daytona --remove
```

An inherited `DAYTONA_API_KEY` overrides the saved Daytona key for one process. Set `DAYTONA_API_URL` to use a Daytona API endpoint other than the public one. The key is never printed, is never passed to the sandbox, and is not accepted as a command-line value. Saving it creates no sandbox and incurs no Daytona usage.

Passing a Workbench reference narrows the provider choices to routes allowed by that package and checks readiness with that Workbench's runner and runtime. `--runtime` selects one of its declared runtimes, and without it `wb connect <ref>` uses the first declared runtime. So `wb smoke`, `wb view`, and run preflight always name the runtime in their connect hint, such as `wb connect my-expert --runtime docker`.

`wb connect` records which compatible provider and authentication method should be preferred for that runner and runtime. A single run can select a different configured or authenticated connection without changing the default:

```sh
wb run project-core --connection openrouter --task "Review this migration"
```

An override must match one of the provider routes allowed by the Workbench. Resolution order is the explicit `--connection` override, the runner/runtime default, then the first allowed authenticated route in manifest order. Connection defaults, including the selected authentication method, are stored in `~/.workbench/connections.json`. No login command is injected into a Workbench conversation, and no Workbench package or model is modified by selecting a default.

If the selected credential of a runner that supports first-run sign-in is missing, the first foreground task run starts the real execution runtime, asks the runner for the configured browser or headless authorization flow, displays its URL and instructions, waits for completion, and then continues that same run. Detached execution refuses to start an invisible first-time login and directs the user to run a foreground task once. For runners without first-run sign-in, and for API-key entry, nothing happens during a run; connect the key with `wb connect` or pass it with `--env-file`.

The provider menu is the intersection of providers serving catalog models and the selected harness version's capability map; model availability alone never implies that a harness supports a provider. Versioned harness maps may be delivered with the verified model metadata, with an engine-bundled map for the pinned harness version as the offline and compatibility fallback. Runtime-specific constraints, such as browser versus headless authentication, remain enforced by the engine.

Local Workbenches use the runner's normal local credential store. For a runner with a native credential file, Docker keeps its credentials in a private named volume, and E2B keeps them beneath the private Workbench data directory, copies that store only into fresh E2B sandboxes using that runner, and synchronizes changes back during orderly cleanup. The E2B control key and native provider credentials are separate: `E2B_API_KEY` stays on the host, while the runner's provider credential must exist inside the sandbox so the runner can authenticate. Credentials are never written to the Workbench package, workspace, run records, normalized events, or artifacts.

Environment-backed provider routes remain supported through inherited environment, `--env-file`, or `--env`. The CLI checks whether an allowed route is ready but does not interpret or rewrite provider tokens. Because some runners keep all provider logins in one native file, an E2B sandbox receives the native store for that runner rather than a parsed provider-specific subset. Treat the sandbox provider and Workbench image as part of the credential trust boundary.

`wb connect --worker <slug> <runner>` connects a runner on an organization's worker, for your own runs there, from any machine; see [Member sign-ins](#member-sign-ins).

Each runner is distributed by its own project and must be installed in the selected runtime:

```sh
npm install -g opencode-ai
npm install -g @earendil-works/pi-coding-agent
npm install -g @anthropic-ai/claude-code
```

Bind additional repositories or directories only when the manifest declares them:

```sh
wb run project-core --dir ./app --workspace api=../api \
  --workspace schemas=../schemas --task "Review the cross-repository change"
```

Required bindings fail before runner launch. Inside a local run, the resolved paths are exposed as `WORKBENCH_WORKSPACE_API` and `WORKBENCH_WORKSPACE_SCHEMAS`. Docker and E2B use the same names with deterministic paths such as `/workspaces/api`. Docker enforces read-only declarations at the mount boundary. E2B stages isolated copies and returns declared read-write changes as pending outcomes for explicit acceptance. Local access declarations are preflight checks, not an operating-system sandbox.

Use `--dry-run` to inspect the translated runner invocation without executing it. A terminal shows a concise summary; `--json` or piped output returns the complete translation:

```sh
wb run project-core --task "Review this migration" --dry-run
```

### Requirements and runtimes

A `spec: 1` Workbench declares what its environment must satisfy with `requirements` (optional) and the providers it supports with `runtimes` (required). Spec 0 is frozen legacy and keeps its single `runtime` with top-level `image` and `docker`; spec 1 rejects those three fields, and spec 0 rejects `requirements` and `runtimes`. The engine reads both specs and treats a spec 0 `runtime` as a one-entry `runtimes` map internally. `wb init` writes spec 1.

```yaml
spec: 1
requirements:
  os: [linux]
  arch: [x64, arm64]
  cpu: 4
  memory_gb: 8
  gpu: false

runtimes:
  local: {}
  docker:
    image: ghcr.io/example/project-workbench:0.4.0
  e2b:
    image: ghcr.io/example/project-workbench:0.4.0
```

The providers are `local`, `docker`, `e2b`, and `daytona`. `daytona` requires a `class` of `linux`, `windows`, `gpu`, or `macos`. `image` is optional in the schema, but the reference engine cannot prepare a daytona entry without a published `image`. Only the `linux` class runs today. The sandbox is created from the daytona entry's own image; there is no fallback to the docker entry's image.

`run`, `smoke`, and `build` accept `--runtime <name>`. Without it the first declared runtime is used. Naming a runtime the Workbench does not declare fails and lists the declared ones. A resumed session keeps the runtime it started on.

```sh
wb view project-core
wb smoke project-core --runtime docker
wb run project-core --runtime e2b --task "Review this migration"
```

`wb view` lists every declared runtime and the requirements. For a Workbench with `gpu: true` it also shows the GPUs found on this machine and whether the local runtime accepts them (`gpu` in `--json`). Requirements are checked against the selected runtime before anything is prepared or launched, and `smoke` lists the GPUs it checked:

- Local compares OS, architecture, CPU count, and total memory with the host. A GPU requirement passes when the engine finds a GPU: `nvidia-smi --query-gpu=name,memory.total` on Linux, `system_profiler SPDisplaysDataType` on macOS. When neither lists one, the run is refused with the reason, such as `nvidia-smi is not installed`. Pass `--allow-unchecked-gpu` to `run` or `smoke` to run anyway on a GPU that discovery cannot see.
- Docker and E2B need `linux` in `os` or no `os` constraint. Docker also needs the host architecture in `arch` and applies `cpu` and `memory_gb` as container limits. Docker runs a GPU requirement when `docker info` lists the NVIDIA container runtime, and passes `--gpus all` to its containers; it refuses one without that runtime, and always on macOS, where Docker containers cannot reach a GPU. E2B refuses a GPU requirement, does not enforce `arch`, `cpu`, `memory_gb`, or `disk_gb` in this engine, and `smoke` reports them as unchecked.
- Daytona needs its class to match `os`: `linux` needs `linux`, `macos` needs `macos`, `windows` needs `windows`, and `gpu` needs `linux` with `gpu: true`. The engine runs only the `linux` class and refuses `gpu: true`. It applies `cpu`, `memory_gb`, and `disk_gb` as the sandbox's resources, and `smoke` reports `arch` as unchecked.

### Run in Docker

A Docker Workbench can name a published OCI image or a Workbench-local Dockerfile:

```yaml
runtimes:
  docker:
    image:
      build: ./Dockerfile.workbench
      context: .
```

`run` automatically pulls or builds the declared image. Use `build` to prepare it explicitly, then `smoke` to verify the runner, declared tools, authorizations, instructions, and skills inside the container. `smoke` makes no model request:

```sh
wb build project-core
wb smoke project-core
wb run project-core --task "Review this migration"
```

Declare the image reference in the package, store the version with `wb push`, then push its locally built image. The organization comes from `org/name@version`; `--org <slug>`, when given, must match it:

```sh
wb login --org example
docker build -t project-core-local .
wb push .#project-core --org example
wb image push project-core-local example/project-core@0.4.0
```

`wb image push <local image> <org/name@version> [--org <slug>] [--client <executable>]` resolves that exact version with the organization's key before exporting or uploading. A missing version fails with a pointer to `wb push` first. It exports the local image, skips blobs already present in the registry, uploads missing blobs in bounded chunks, and publishes the original OCI manifest under `images.workbenches.dev/example/project-core:0.4.0`. Each Workbench owns its repository; the tag replaces every version character outside `[A-Za-z0-9._-]` with `_` (`1.0.0+build.7` becomes `1.0.0_build.7`). A stored version's tag accepts an image once; registry refusals are printed unchanged. A version may name a registry image only in its own Workbench's repository, using its own tag or an earlier version's tag. The old image `--as` and `--tag` flags fail before any request and show the new form. The source image can have any valid local name. Progress is written to stderr. On success a terminal shows `Pushed image · <ref>`, and piped output is `pushed<TAB><ref>`. This is the exact reference to name in the manifest. Use `--client` to select an OCI-compatible client that supports the Docker `image save` interface (default `docker`).

Standard OCI clients can authenticate explicitly too. `wb image login` takes `--org <slug>` to choose the connected organization and `--client <executable>` to choose the OCI client (default `docker`):

```sh
wb image login
docker tag project-core-local \
  images.workbenches.dev/example/project-core:0.4.0
docker push images.workbenches.dev/example/project-core:0.4.0
```

Direct client pushes are subject to the registry edge's per-request body limit. Use `wb image push` for images with large layers because it controls the upload chunk size. Standard Docker pulls work for images published through either path.

The Workbench declares the image before storing its version:

```yaml
runtimes:
  docker:
    image: images.workbenches.dev/example/project-core:0.4.0
```

Publishing requires a Workbench registry account with access to the selected publisher. Use a versioned tag for a published Workbench and avoid changing the image behind that tag.

Published tags are pulled and execution uses the resolved repository digest. Local builds use a content-addressed cache and a staged build context that excludes common credential stores and secret-bearing files. The target workspace is mounted read-write and the Workbench package is read-only. Named workspaces are mounted beneath `/workspaces/<name>` with their declared read-only or read-write access. Generated runner state is isolated in a writable, ephemeral mount because some runners update their own configuration at launch. The container root filesystem is read-only and `/tmp` is a writable temporary filesystem. The engine does not impose a CPU, memory, or temporary-filesystem size limit in execution protocol 0 beyond the declared `requirements`.

The reference binaries currently support macOS and Linux. On platforms that expose a numeric host user and group, containers run under that identity so workspace writes retain host ownership. Docker Desktop still mediates bind mounts through its virtual machine, so filesystem performance and permission details can differ from native Linux. Images must tolerate a read-only root and write caches beneath the provided temporary `HOME`.

Multi-turn Docker sessions keep the runner inside the container. A runner that reads standard input gets piped input, and a runner's native HTTP service listens inside the container and is published only to a dynamically assigned host loopback port. Native session files live in the Workbench session's private host directory and are mounted read-write so a later container can resume the same native context.

If the Workbench itself must use the host Docker engine, it must declare that high-risk requirement:

```yaml
runtimes:
  docker:
    image: ghcr.io/example/project-workbench:0.4.0
    docker:
      engine:
        mode: host
```

The declaration is not authorization. Every smoke or run requires an explicit grant:

```sh
wb smoke project-core --allow-host-docker
wb run project-core --allow-host-docker --task "Start the local stack"
```

Host Docker access is effectively administrative access to the Docker host and can escape the Workbench container's isolation. The image must contain the Docker CLI; preflight verifies both the CLI and daemon before model execution. Host-engine runs preserve host workspace paths inside the Workbench container so nested Docker and Compose bind mounts resolve correctly. Other Docker engine modes and non-Unix contexts are rejected rather than silently substituted.

### Run in E2B

An E2B Workbench uses the same image declaration as Docker and requires an E2B API key on the host. Connect once, then run normally:

```yaml
runtimes:
  e2b:
    image:
      build: ./Dockerfile.workbench
      context: .
```

```sh
wb connect --runtime e2b
wb build project-core
wb smoke project-core
wb run project-core --task "Review this migration"
```

`wb smoke` makes no model request, but on E2B it creates a real sandbox to check the runner and tools, which is billable E2B usage.

The image can be a public OCI reference or a Workbench-local Dockerfile. The reference engine builds and caches an E2B template for that image, then creates a fresh sandbox for each execution. Use versioned image tags or digests because an existing template identity is reused. Images must include the selected runner, every declared tool, `git`, and GNU `tar` with `--null` support.

Before launch, the engine snapshots only the declared runtime assets. The primary workspace is staged at `/workspace`, named workspaces at `/workspaces/<name>`, and the Workbench package at `/workbench`. Gitignored workspace files, repository metadata, common credential stores, dependency trees, and common secret-bearing files such as `.env` are excluded. Read-only assets are copied into the sandbox and are never synchronized back. A separately staged asset nested beneath a writable directory is excluded from that parent snapshot. Remote edits, additions, modes, and deletions are collected against the original baseline as durable pending changesets, never automatically applied to the host. Read-write single-file assets are rejected.

Input and output transfers each have a 512 MiB safety limit, enforced against uncompressed content. The saved E2B key, or an overriding `E2B_API_KEY`, is used only by the host control plane and is never sent to the sandbox. The sandbox receives manifest-declared environment values for allowed model routes and, when its selected runner has a native credential file, the private native credential store for it. Connecting E2B saves the key but performs no E2B work; the separate model-provider connection path does not require the key. If the configured credential of a runner that supports first-run sign-in is missing, the first real foreground task run performs the headless authorization inside the sandbox that was created for that run, then continues the run after authorization succeeds.

E2B runner credentials live beneath `~/.workbench/runtime-credentials/e2b/<runner>`, with private directory permissions. They are staged separately from packages and workspaces, then synchronized back before the disposable sandbox is destroyed. Existing local credentials are not modified if staging or startup fails. A host process crash before cleanup can lose a newly completed remote login.

Normal completion collects outcomes before destroying the sandbox. Failure and cancellation collect partial outcomes when possible. If collection fails, the engine retains a private recovery checkpoint and pauses the original sandbox when possible. The 60-minute provider timeout pauses a crash survivor without preserving its memory. `wb clean` can find managed E2B sandboxes in the same scoped Workbench data store and removes only those whose run is terminal, or whose run is missing and whose sandbox is paused, and only when `--apply` is passed. A running sandbox with no matching local run is protected because it may belong to another host using the same scoped store. Prepared E2B templates are cached and are outside the `wb clean` contract.

Pending recovery checkpoints protect their run history and original sandbox from ordinary cleanup. Use `wb outcome <run-id> --recover` to collect partial work from that sandbox, or `--discard-recovery` to explicitly abandon it. These actions require the host's E2B key but create no new sandbox or model work.

The provider does not automatically retry template builds, sandbox creation, command starts, transfers, or native-state synchronization because an ambiguous remote outcome could duplicate billable work or replay a mutation. Cleanup is still attempted after failure. Terminal run events include E2B duration, CPU and memory shape, and a clearly marked infrastructure cost estimate when sandbox metadata is available. This stays separate from model tokens and model cost in `usage.updated`.

E2B is copy-based rather than mount-based. A resumed Workbench session runs in a fresh sandbox after its native session state and runner credential store are copied in. Outcome recovery is separate from conversation resume and requires the original checkpoint and provider filesystem to survive. Already-collected outcomes can be inspected, exported, and explicitly applied without a live sandbox or E2B key.

### Run in Daytona

A Daytona Workbench declares the `linux` class and a published image on its daytona entry:

```yaml
runtimes:
  daytona:
    class: linux
    image: ghcr.io/example/project-workbench:0.4.0
```

```sh
wb connect --runtime daytona
wb smoke project-core --runtime daytona
wb run project-core --runtime daytona --task "Review this migration"
```

`wb smoke` makes no model request, but on Daytona it creates a real sandbox to check the runner and tools, which is billable Daytona usage.

The engine creates a fresh Daytona sandbox for each execution and deletes it at cleanup. The sandbox starts from a named Daytona snapshot of the image pinned to its digest, which the engine creates through Daytona's snapshot API the first time it is needed and every later run with the same image and resources reuses; a cold snapshot may take several minutes, and the engine waits up to 30 minutes for it. A tag is resolved to its digest from the registry anonymously, and for a private image with the login Docker keeps for that registry from `docker login` or `wb image login`; Daytona pulls the image itself, so a private registry must also be added to the Daytona account. It never falls back to another runtime entry's image. The reference engine does not build Workbench-local Dockerfiles on Daytona yet, although Daytona itself can build from a Dockerfile; publish the image instead. The image must include the selected runner, every declared tool, `git`, and GNU `tar` with `--null` support. For repository runs the engine installs `git` and `gh` in the sandbox when they are missing (on Daytona, an image without `git` and `gh` needs a root user or passwordless `sudo`).

Staging, exclusions, pending outcomes, and the default 512 MiB transfer limits match E2B: `/workspace`, `/workspaces/<name>`, and `/workbench` hold isolated copies, and remote changes return as pending outcomes that only `wb outcome <id> --apply` applies. `cpu`, `memory_gb`, and `disk_gb` requirements become the snapshot's resources, and so the sandbox's. The sandbox has a 60 minute lifetime: the engine sets Daytona's wall-clock TTL, which destroys the sandbox that long after creation in any state, even if the CLI process dies. It carries the labels `dev.workbenches.managed`, `dev.workbenches.run`, and `dev.workbenches.scope`.

The reference CLI does not use Daytona's stop, start, pause, archive, or recover operations to preserve or recover sandboxes. It deletes each sandbox at cleanup and resumes linked sessions in fresh sandboxes. The engine provides no interactive native runner authentication flow or cost estimate on Daytona. Model credentials come from the runtime- and runner-scoped store saved by `wb connect`, the environment, or `--env-file`. See the [Daytona provider contract](EXECUTION.md#reference-daytona-provider) for the full list of limits.

### Returned results

On the optional workbenches.dev hosted service, `wb outcome --cloud wb_...` lists returned files, `--export ./results` downloads their original bytes into a new directory, and `--diff` prints the repository patch. Cloud outcomes do not support local application or sandbox recovery.

Each durable execution collects changesets, artifacts, and links into an immutable outcome before disposable runtime cleanup. Local and Docker changes are already present in mounted host directories. E2B and Daytona changes remain pending until you accept them explicitly:

```sh
wb outcome wb_...
wb outcome wbo_... --json
wb outcome wbo_... --export ./review-bundle
wb outcome wbo_... --apply
```

Apply checks the producing run's workspace bindings and original fingerprints before changing any file. Conflicts leave host files untouched. Export creates a self-contained bundle and refuses an existing destination. Neither action requires another model turn, harness login, or runtime key.

A Workbench can write reports, screenshots, images, or other files beneath `WORKBENCH_OUTPUT_DIR` with its harness's existing tools. An optional top-level `outcome.json` adds summary, artifact metadata, and HTTP/HTTPS links. Original artifact bytes are preserved without image resizing or transcoding. The CLI points to local files rather than rendering images inline; `wb outcome` inspects collected results. A PR link is returned data, not permission for the engine to publish a branch or open a PR automatically.

The result store allows up to 5 GiB per file and 20 GiB per outcome, with a 20 GiB retained-content budget; files exceeding a limit or available disk space are skipped with named warnings rather than failing the run. Retained outcomes are never silently removed. See [OUTCOMES.md](OUTCOMES.md) for the versioned contract, outbox JSON, receipt states, recovery limits, and explicit cleanup behavior.

### Sessions and background work

Use `wb attach --cloud wb_...` to follow or replay a run on the optional workbenches.dev hosted service, with the same human, `--json`, and `--final` rendering. `wb ps --cloud` lists active organization runs (`--all` includes finished runs), and `wb kill --cloud wb_...` submits cancellation for a cloud run.

```sh
wb run project-core --task "Perform the migration" --detach
# wb_...

wb attach wb_...
wb attach              # latest session
wb attach wb_... --json
wb ps                  # active and resumable sessions
wb ps --all            # all session history
wb kill wb_...
wb resume wb_... "Review the latest change"
wb resume wb_... --task "Run the checks" --detach
wb resume wb_... --task "Continue" --allow-host-docker # reauthorize a declared host engine
wb clean                            # preview terminal history older than 30 days
wb clean --older-than 7d --apply
```

Every execution belongs to one stable Workbench session. The first run shares its `wb_...` ID with the session; later resumes create internal runs while the session ID stays fixed. Detachment only controls whether the current process is watching the active run. A session can also have a display name, but the stable ID remains the only automation and resume key.

Attaching observes or replays the latest run without taking control or starting model work. Resuming requires new input and either joins an active run's follow-up queue or starts a new internal run from saved native context. Use `wb send` for ordinary agent-driven continuation.

`wb resume --cloud <id>` refuses with `resume is not available for cloud sessions yet`. The public API does not support continuing a cloud session; the CLI sends no request and reads no task input.

Resuming with a task sends one non-interactive continuation through the same session. It joins an active run's follow-up queue or starts a linked internal run when the previous one is closed. `--detach` returns the stable session ID while that continuation runs in the background. Killing cooperatively terminates the active run without deleting the session or its resumable context.

`wb status` shows live progress for every active run on the machine, plus runs that finished in the last 10 minutes: a plan bar from the agent's todo list (`plan.updated`) with the current todo, elapsed time, and cost. A run waiting on input shows that first, with its `wb answer` command. When the current todo passes a typical todo's tool calls, the line adds the count in orange, which also shows a todo list the agent stopped updating. "Typical" is the run's own median once three todos have finished, otherwise the median over the Workbench's finished runs.

```sh
wb status              # one line per run
wb status --line       # one line for a status bar
wb status --json       # run summaries for other tools
```

`--line` suits any status bar that runs a command, such as Claude Code:

```json
{ "statusLine": { "type": "command", "command": "wb status --line", "refreshInterval": 1 } }
```

Status folds each run's event log incrementally into a cache row in the local database, so frequent polling reads only new events.

`wb status --cloud` shows the connected organization's active runs and runs finished in the last 10 minutes on the optional hosted service. Human, `--line`, and `--json` output use the local progress summary shape. Cloud queued, provisioning, and starting runs map to `dispatched`; runs waiting on input map to `running` with `pending_input`. Public events supply activity, plans, tool counts, and pending input; run timestamps and reported cost supply elapsed time and cost. Cloud status reads events on each invocation without a local process probe or cache, and uses the run's completed todo counts, or the default of 15 tool calls, for its long-step warning.

### Agents over MCP

Agents can use `mcp.workbenches.dev` for work on workbenches.dev, including work assigned to [self-hosted workers](#workers).

Headless callers can supervise the same engine without keeping a client attached:

For the optional workbenches.dev hosted service, `wb wait --cloud wb_...` observes the first turn boundary after `--after`, pending input, or termination with the local JSON result fields and exit codes; `--timeout` leaves the cloud execution running. `wb send --cloud wb_...` accepts text, `--task-file`, or `--stdin`, with `--steer` and `--queue` mapping to cloud commands; receipts include the cloud command ID as `input_id`, `after_sequence`, and an additive `command_status`, which reports API acceptance rather than runner delivery.

`wb answer --cloud wb_... request_id allow` uses the same optional hosted service to answer permissions or questions, including JSON string arrays, `--response-file`, and `--stdin`. `--reject` is not available for cloud runs yet.

```sh
wb run project-core --task "Review the migration" --detach --json
wb wait wb_... --timeout 120 --json
wb send wb_... "Check the rollback" --json
wb send wb_... "Focus on cleanup" --steer --json
wb send wb_... --task-file followup.txt --queue --json
wb answer wb_... request_id allow --json
```

Detached `run` and `resume` with `--json` return one launch receipt, not an event stream. `send` returns a receipt containing session/run/input IDs and an `after_sequence` cursor. Ordinary sends reject an active turn instead of silently queuing it. `--steer` requires an active execution; `--queue` explicitly requests a FIFO follow-up. Sending to a closed resumable session starts a fresh run from its saved native context. `--task-file` and `--stdin` are explicit alternatives to text, not implicit fallbacks.

Waiting with a session ID selects its latest run. A linked run ID selects that exact execution. The session and its first run share an ID, so use `--run` to explicitly pin any run, including the first. Sequence cursors belong to a single run; use the receipt's `run_id` with `--run --after` when observing a submitted input, even if the session is continued again:

```sh
wb wait wb_... --run --after 42 --timeout 120 --json
```

`wait` prints one snapshot with state, sequence, final response and usage, outcome ID, and pending permission/question/authentication requests. It returns the first completed turn after the cursor, even if queued work starts immediately. `turn_completed` means that turn replied, not that execution or runtime cleanup finished. Repeat with `--after` set to the returned `sequence` to observe the next boundary or final `completed` result. Without a cursor, observation starts at the beginning of that run. See [Exit codes](#exit-codes). A timeout or interrupted wait never cancels the run. Waiting does not attach a controlling client, start authentication, or keep a runtime alive.

`answer` resolves only a currently reported request ID. `allow` grants a permission once; `deny` rejects it. Multiple questions accept JSON string arrays, such as `[["First option"],["Second option"]]`. Use `--response-file`, `--stdin`, or `--reject` when appropriate. Authentication requests expose the runner's URL and instructions, never a credential-submission channel. `ps --json` includes `state`, `needs_input`, and pending requests; local results also include `usage_total`, preserving any `cost_unknown: true` marker. Native runner capabilities still apply: these commands do not invent permissions or questions for a harness that does not support them.

Run and session data is never removed by `wb clean` until `--apply` is passed. The default policy selects terminal, non-resumable sessions and obsolete run history older than 30 days. Active runs are never eligible. Native resumable context and its latest run are protected unless `--include-sessions` is also passed. Repository sessions also retain all earlier attempt outcomes needed for cumulative delivery until the session is removed. To explicitly clear all terminal history, including resumable context, use `wb clean --older-than 0s --include-sessions --apply`. `--json` returns the same preview or result as a machine-readable report, including byte counts and protected resources.

Durable Docker runner containers and E2B sandboxes carry Workbench ownership metadata scoped to the current data directory. Normal exits destroy them. `wb clean` detects scoped resources whose run is terminal. It also detects Docker containers whose run is missing and paused E2B sandboxes whose run is missing. Removal still requires `--apply`. It does not remove images, build caches, E2B templates, runner credential volumes, or unrelated runtime resources.

### Agent-driven sessions

The calling agent drives multi-turn work through `wait`, `send`, `answer`, and `attach`. `wb run <name>` requires an initial task, and `wb resume <id>` requires new input. Every adapter supports multi-turn context, streaming, image input, follow-up input, cancellation, and tool events. Steering, native permission decisions and questions, and MCP depend on the runner and are listed in the [runner capability table](EXECUTION.md#reference-runner-adapters).

Questions use one runner-neutral contract for choices, free-form answers, and multi-select prompts when the selected runner exposes a native question protocol. `wait` reports the normalized request and `answer` returns the response through that native protocol. The raw answer control message remains transient and is not written as event data. A runner can still reference the answer in later assistant output. A request can carry a batch of prompts and multi-select choices when the runner's protocol does.

`send --steer` changes an active turn, while `send --queue` explicitly schedules a follow-up. The receipt and normalized input lifecycle show when the runner accepts and delivers it. `kill` cancels the active execution. Image generation and normalized image output are not implemented yet.

Source edits apply only to future runs. Every session resumes from the package bytes it captured at start, regardless of later source edits.

Session-capable runs use one background session worker in foreground and detached modes. Normalized events survive a caller disconnect, and `wb attach` observes the same live or retained event stream without taking control. An active turn and queued follow-ups continue after a foreground observer exits, then the unattended worker closes while its native context remains resumable. User prompts, permission decisions, and question answers are transient control messages, not durable run history.

Supported sessions continue through `wb send` or task-bearing `wb resume <session-or-run-id>`. An active session is reused instead of duplicated. A closed session creates a new durable run linked to the same stable session. The selected runner remains the source of truth for model context and resumes from its own native session state. Docker mounts native state into each new container. E2B copies native state into each new sandbox and synchronizes it back on orderly cleanup. A session remains locked to its original Workbench version, runner, model, runtime, workspace, and workspace bindings. Workbench-managed Docker credentials remain in the runner's private named volume, and E2B runner credentials persist in private runtime storage independently of native session state. A Workbench that declares host Docker access must be explicitly reauthorized with `--allow-host-docker` for each resumed run.

### Registry organizations

`wb login` runs a browser approval that connects exactly one organization and stores a key for it in `~/.workbench/credentials.json` (mode 0600). Every account has a personal organization by default. The CLI holds keys for several organizations per registry URL, with one default:

```sh
wb login                 # first login becomes the default
wb login --org example   # connect example and make it the default
wb org list              # held organizations, default and expiry
wb org use example       # change the default
wb whoami                # default organization, user, scopes, key expiry
wb logout --org example  # revoke that key and forget it
```

`--org` on `login` must match the organization approved in the browser, or nothing is stored. `wb push` uses the default organization, or the one named with `--org <slug>`. `wb image push` uses the organization in `org/name@version`. `wb publish` and `wb unpublish` use the organization in `org/name`; `--org`, when given, must match it for all three commands. `wb logout` without a flag signs out of the default; removing the last key deletes the credential file. `--publisher` was removed and now fails with a pointer to `--org`. A credential file from an older CLI is ignored: run `wb login` once.

### Workers

A worker connects your own machine to workbenches.dev as a self-hosted runner: runs started there execute on it instead of in a hosted sandbox. It needs a workbenches.dev account, and nothing else in `wb` depends on it. It is personal at first: only the runs you start go to it. As its owner you can share it with your organization on workbenches.dev, and then every member's runs can go to it, local runs included. Every run executes as the machine's account, with no sandbox, so anyone who runs on a worker can read everything that account can, other members' sign-ins included: share a machine set aside for the work, such as a Mac mini your team builds on. workbenches.dev stays the orchestrator: a run started from the API or `mcp.workbenches.dev` can go to a worker instead of a Daytona sandbox, and the worker reports the same normalized events a cloud run does. Everything is done from a shell on the host, usually over SSH; no desktop session is needed. `wb worker` supports macOS and Linux. On Windows, `wb worker start` fails with "wb worker is not supported on Windows yet".

```sh
wb login [--org acme]                               # first, on the worker and on every member's machine
wb worker start --name mini [--org acme] [--runtimes docker,local] [--slots 2]
wb worker status [--json]
wb worker logs [-f]
wb worker stop [--now]
wb worker remove [--now]
wb connect --worker mini claude-code               # or opencode or pi, from any machine
```

Run `wb login` first. Without it, `wb connect --worker` and the first `start` on a machine fail with `Sign in first with wb login`. `start` on a machine that is not yet a worker registers it first, with your own `wb login` for the default organization or the one `--org` names; you need to be a member of it, and you become the worker's owner. It stores a worker key in `$WORKBENCH_HOME/worker/worker.json` (mode 0600). The key can only connect as that worker, and your login key never reaches it. On a registered machine `--name` may be left out; a different name fails with `This machine is already the worker mini. Run wb worker remove first.` The registration follows `--api-url`, and the worker keeps using the API it registered with.

`start` then installs and starts a background service, and returns: a launchd agent in the user's background domain (`user/<uid>`) on macOS, and a systemd user service with lingering enabled on Linux, so the worker keeps running after the SSH session ends. It prints `Worker mini is online for acme. 1 slot, runtimes docker, local. Follow it with: wb worker logs -f` once the worker connects, or that it started and is still connecting. A worker offers every runtime this machine can run; `--runtimes` only narrows that, for example `--runtimes docker` turns local runs off. `--slots` sets how many runs it takes at once. Both are remembered for the next `start`. The service runs with the `PATH` of the shell that started it, so Docker and runner CLIs are found the same way.

| Runtime | Offered | What a run gets |
| --- | --- | --- |
| `docker` | When Docker is reachable as the worker starts | One container per run from the Workbench's own image, sized by its `requirements`. The host needs only `wb` and Docker. |
| `local` | Always | The run executes on the host as the account that started the worker, with this machine's tools and Docker, and the starting member's directory as its home. |

The worker checks both each time it starts, and the person who starts a run never picks one: workbenches.dev places a run on the first runtime its Workbench declares that the worker offers.

#### How a worker run differs from `wb run`

Everything a worker does differently from `wb run` on the same machine is here.

| | On a worker |
| --- | --- |
| Who runs | The owner, and every member of the organization once the owner shares it |
| As whom | The machine's account, local or docker, with no sandbox |
| Home of a local run | The starting member's directory; an empty one for a run started with an organization API key |
| Credentials | The connection the run asks for, else the member's connection for its runner when the Workbench's model routes allow its provider, else the provider keys workbenches.dev sends with the run. A member connection the routes allow but that is not signed in fails with an error naming `wb connect --worker`, never moving to the organization's keys |
| The account's own logins | Never used: runner sign-ins, `gh`, git configuration, and Docker settings of the account stay out of every run. A docker run uses only the account's Docker CLI plugins, such as buildx, to build a Dockerfile image |
| Docker | Every run reaches the daemon of the account's current Docker context, resolved when the worker starts. A docker run mounts the starting member's sign-ins as the runner's credential root |
| Claude Code on macOS | The member's login is kept in a keychain of the member's own, in their directory, which the worker unlocks before each local run and sign-in. No container can read it, so a Claude Code docker run on a Mac fails before any model call and says to use a Linux worker |
| OpenCode's ChatGPT subscription | Signs in with its device code, since the browser callback cannot reach the worker |
| Repositories | Cloned only from GitHub or the worker's own API, following no redirect, with the run's own token |
| Runner versions | A local run is refused when the machine's runner is older than the engine supports |

`start` fails when this machine can run none of the allowed runtimes. A worker rejects a run whose runtime it does not offer, whose Workbench does not declare that runtime, whose `requirements` (os, cpu, memory_gb, gpu) this machine cannot meet, or that arrives with every slot busy, and the server shows the reason. A worker reports the GPUs it finds, with each name and, for NVIDIA, its memory, every time it connects. A local run that needs a GPU passes on that discovery alone, since a worker run has no `--allow-unchecked-gpu`.

`status` shows whether the worker is online or offline and since when, its organization, how many slots are busy, and one line per active run with its workbench, run id, runtime, and age. It also reports the daemon's engine version and disk use. When a newer release exists it says `wb 1.10.2 is available. Run wb update, then wb worker start.`, and when the installed `wb` is newer than the engine the daemon runs it says to run `wb worker start`. The release check is the one `wb update --check` makes; without a network it is left out. The worker never updates itself. `--json` adds `wb_version` and `disk`: `home_bytes` counts regular file bytes under the worker home, `workspaces_bytes` counts workspaces, `outcomes_bytes` counts outcome metadata and blobs, `free_bytes` is current available filesystem space, and `measured_at` dates the byte counts. The daemon measures at startup and each hourly sweep; status reads the cached measurement without traversing workspaces. Counts and `measured_at` are null until the first measurement, and remain dated while the daemon is stopped. Symlinks are not followed.

```text
Worker mini is online for acme since 14:02:11 (15m 37s). 1 of 1 slot busy, runtimes docker.
  threejs-game  wb_d8m99qyw2e4qqhitfff63f1n  docker  12m 8s
Engine 1.8.1.
Disk: 1073741824 bytes held (805306368 workspaces, 268435456 outcomes); 4294967296 bytes free. Measured 2026-10-22T14:02:11.000Z.
```

`logs` prints the lifecycle log, and `-f` keeps following it:

```text
[mini] 14:02:11 online, 1 slot, docker 27.3.1, runtimes docker
[mini] 14:05:40 threejs-game started  wb_d8m99qyw2e4qqhitfff63f1n  by matty  "Build a pirate game..."
[mini] 14:09:02 threejs-game needs input  permission: bash "npm install"
[mini] 14:17:48 threejs-game completed in 12m 8s  PR #12
[mini] 14:30:00 reconnected after 4s offline, 0 events resent
```

Log lines carry names, ids, states, and a short task excerpt. A run is named by its workbenches.dev run id, and `by` names the member who started it when they have connected a runner on this worker with `wb connect --worker`. Log lines never contain credentials, environment values, or task output. The worker also sends them to workbenches.dev.

`stop` waits for active runs to finish and takes no new ones meanwhile, printing how many runs it is waiting on; `--now` cancels them first. Once no run is active, the worker waits up to 5 seconds for workbenches.dev to store its last events, and sends anything not stored again after the next `start`. Either way the service is stopped and does not start again at boot until the next `start`. `remove` stops the worker the same way, removes the service, revokes the key with workbenches.dev, and deletes it locally. When the API cannot be reached the key is kept, so `remove` can be run again.

Runs are ordinary detached engine sessions in the worker's own engine home, `$WORKBENCH_HOME/worker`, never the account's personal runs. A daemon restart or a dropped connection does not stop them. On reconnect the worker lists its runs and sends every event after the sequence the server reports stored, so delivery is at least once and the server dedupes by run and sequence. Events of a session that continues after `send` keep counting up from the previous run's last sequence. Commands from workbenches.dev go through the same session controls as `wb send` (send, steer, queue), `wb answer`, and `wb kill`. A repository workspace uses a short-lived read-only token to fetch directly from GitHub when supplied, falling back to the API proxy if that fetch fails. The token is passed only to that fetch process; `origin` keeps the run's proxy credential for later fetches and pushes, and the agent pushes and opens pull requests itself when the task asks.

When using the optional workbenches.dev hosted service, a worker uploads each outcome file unchanged, straight from its stored blob to storage. The API admits each file using its path, stored size and SHA-256 digest, ordinal, and media type. It can report the file stored or skipped, or return signed part URLs and a part size. The worker reads and sends each part in order with its exact Content-Length and no Authorization header, then completes the file with the ETag headers exactly as received, in part order. A zero-byte file sends one empty part. Failed begin, part, and completion requests get up to three attempts with waits between them; earlier successful parts are never resent. A file that still fails adds `outcome_upload_failed`, and collection continues with the next file. Credentials remain redacted from paths, every manifest text field, warnings, and error messages. File contents are not redacted or copied for upload. Changesets upload only their `review.diff`, not after-file copies; their entries remain in the manifest. The manifest is sent last with upload warnings.

The time limit starts at acceptance and includes launch: an overdue launch is aborted and fails with its current step; a started run is cancelled. Cancel also works during launch; session cancellation, including `wb kill`, waits at most 30 seconds for acknowledgement before killing the process tree and removing its run-labeled containers. Other commands are rejected during launch, and command delivery is bounded to 60 seconds.

A started Docker run whose container is absent for 60 seconds fails with `The run's container is gone` and its process tree is killed. Each Docker liveness call has a 10-second timeout; errors and timeouts mean unknown and never establish that a container is gone. Local runs keep process-only liveness.

A run's credentials and environment values are held in the worker's memory only and never written to disk or logged. Its repository token is the exception: like a hosted run's, it sits in the checkout's `origin` remote so the agent can push, and workbenches.dev revokes it when the run ends. A repository run without a run token gets no token: the worker never falls back to `gh auth token` or any other credential of the account. A `docker` run's Docker client gets a configuration directory of its own, `$WORKBENCH_HOME/worker/docker/<run id>/`, whose `config.json` holds only the run's private image pull credential, or nothing, with the file `0600` in a `0700` directory. The image pull and the pre-run check use it, never the daemon's environment or the account's `docker login`, and the directory is removed when the run ends, or at the next start after a crash. The account's `DOCKER_HOST`, `DOCKER_CONTEXT`, and `DOCKER_CONFIG` never reach a run; every run reaches the daemon through the endpoint of the account's current Docker context, resolved when the worker starts. A Workbench that declares a variable the engine owns is refused, and a value the server sends under such a name, for example `BUN_OPTIONS` or `NODE_OPTIONS`, is dropped. Because the run token lives in memory, an outcome is not uploaded when the worker process restarts during the run; the log says so. A follow-up after a restart runs with the starting member's environment again, without the original start's environment values.

Package downloads are accepted only from the API origin the worker registered with, without following redirects, and up to 64 MiB.

Worker sessions expire exactly seven days after their last run ends. A continuation before that boundary starts a new window when its run ends; session renames do not extend it. An expired session cannot be continued, even before cleanup runs. The worker sweeps at startup before connecting and then hourly, removing expired session records, native runner context, linked runs and events, unreferenced outcome blobs, workspaces, and saved packages. Sessions with any active run are protected, including their earlier runs and workspace. Cleanup stays inside the worker's own home, never the account's personal sessions or external workspaces, and refuses linked storage roots. No `wb clean` invocation is needed. A session's outcomes leave the worker sooner when workbenches.dev has confirmed every file of them and together they hold more than the 512 MiB a continuation restores: the worker removes them right after the upload, and a continuation of that session starts without its earlier files. A smaller session keeps its outcomes so a continuation gets its files back, and one with a file the server did not take keeps them until it expires. The lifecycle log is rotated at 5 MiB, keeping one previous file as `worker.log.1`, and the service output `daemon.out` is emptied at 5 MiB.

#### Member sign-ins

Each member who runs on a worker has a directory, `$WORKBENCH_HOME/worker/members/<member id>/`, which is the home of their local runs and holds their runner connections. A member connects a runner there from any machine where they are logged in with `wb login`, their laptop or the worker itself, and the runner does not need to be installed on that machine:

```sh
wb connect --worker mini claude-code
wb connect --worker mini opencode --provider openai --method chatgpt
wb connect --worker mini opencode --provider anthropic --method claude-subscription
wb connect --worker mini pi --provider google --method api-key
```

`wb connect --worker` asks the same provider and method questions `wb connect --runtime local` asks for that runner, or takes them from `--provider` and `--method`, and sends only the choice to workbenches.dev, which asks the worker to carry it out for that member. The worker resolves the method from the same runner code and refuses one the runner does not offer. A connection that is not finished within 10 minutes expires. Your CLI login key never leaves your machine. What you sign in with stays on the worker, where anyone who runs there can read it, so on someone else's worker `wb connect --worker` says so first: `mini is Ada Lovelace's machine. Anyone who runs there can read what you sign in with.`

A subscription method runs the runner's own command-line sign-in for the chosen provider and method, with the member's directory as its home, as the member's local runs run, in a pseudo-terminal on the worker at your terminal's size: `claude auth login --claudeai` for Claude Code, and `opencode auth login` with the provider and method for OpenCode. Its terminal is your terminal: what it draws reaches you through workbenches.dev as it is, and your keys go back raw, so its links, codes, prompts, and menus work as they do on your own machine, Ctrl-C included. Closing `wb connect` cancels it on the worker. Your browser is on another machine, so Claude Code shows a code after you sign in, which you paste at its `Paste code here if prompted` prompt, and OpenCode's ChatGPT subscription signs in with its device code instead of its browser callback. The runner keeps the login in the member's sign-ins, their data home `.local/share` inside their directory: OpenCode in `opencode/auth.json`, and Claude Code in `claude/.credentials.json` on Linux. On macOS Claude Code keeps it in a keychain instead, and a member's directory is their home, so the worker gives each member directory a login keychain of its own, `Library/Keychains/login.keychain-db`. Its random password is kept beside it, owner-only, it never locks on a timer or on sleep, and the worker unlocks it before every local run and sign-in, so macOS never asks for a keychain. The account's own keychains are never touched. OpenCode's Claude subscription runs Claude Code's sign-in, keeps nothing of OpenCode's own, and its runs reach that Claude Code login through Claude Agent. Pi has no command-line sign-in, so a Pi subscription cannot be connected on a worker yet; an API key can be.

An API key method asks for the key, which `wb connect` reads with the input hidden and relays once through workbenches.dev, which keeps nothing. Whitespace in what you paste, such as the line break a long key wraps at, is dropped. The worker saves the key in the member's directory (`connections.json`, mode 0600) for the provider's standard variable, such as `OPENROUTER_API_KEY`. It is never logged, written to an event, or sent to workbenches.dev.

A member's most recent connection for a runner is their default on that worker, like `wb connect` on your own machine. A run they start uses it unless it asks for another connection, and only a run that uses it gets the saved key, local and docker, ahead of an organization key of the same name. Their runs read a runner's login in their sign-ins on either runtime: a docker run mounts the member's sign-ins read-write as the runner's credential root, so it uses and renews the same login their local runs do. That mount takes the place of the Workbench home's credential volume, so one member's docker runs never see another's sign-ins or runner state.

A run uses only the connections of the member who started it. Without one for its runner, or with one whose provider the Workbench's model routes leave out (a ChatGPT sign-in for a Workbench routed only through OpenRouter, say), it uses the provider keys workbenches.dev sends with the run, as a hosted run does. With one the routes allow that is not signed in, it fails and says to connect again. A run started with an organization API key has no member and uses only those keys. A run that asks for a connection the routes leave out fails with `<workbench> does not allow connection <provider>` and the providers it is routed through. With neither, the run fails before any model call with the preflight reason and `Run wb connect --worker mini claude-code.` The account's own runner sign-ins and credential variables never reach a run.

### Internal workbenches, push, publish, unpublish, withdraw, delete

Every organization workbench is internal by default: members and organization keys see it, nobody else does. Anyone else receives a plain 404. Publishing is the single explicit act that makes a stored version public, and it always goes through review.

```sh
wb push [source] [--org <slug>] [--as <name>]
wb publish <org/name> [--version <v>] [--org <slug>]
wb unpublish <org/name> [--org <slug>]
wb withdraw <org/name> [--org <slug>]
wb delete <org/name> [--yes] [--org <slug>]
wb delete <org/name@version> [--yes] [--org <slug>]
```

`wb push` uploads the package as a new immutable internal version, also for a workbench that is already public. `source` is a local package reference (`.#name`, `/path#name`, default `.`) or a saved alias. The workbench is created as internal when missing. `--as` sets the registry name instead of the manifest name. Each push needs a manifest version greater than the latest stored one; the registry rejects anything else with a conflict and the CLI prints its message unchanged. Output is `Pushed acme/ios-expert@1.2.0 (internal)`; the machine record is `push`, `org/slug`, `version`, `digest`, followed by the build id, its state, and its log page when the version has a cloud image build. When the version has a cloud image build, new or reused, the human output names the build and its state and, when the registry provides one, the build page that streams its log. The version can be published once the build is ready. A push to a public workbench also notes that the public version changes only through `wb publish`.

`wb publish` submits a stored release of `org/name` for public review: the newest release by semver that is not withdrawn. `--version` names that release exactly, so a newer release pushed meanwhile is never skipped. It never uploads a package; a local path or saved alias fails before any request, telling you to push first. Prereleases, withdrawn versions, and versions that are not stored fail with an error, the registry refuses a release older than the newest one, and the registry also refuses a version whose image is not ready. It prints the submission id, status, and dashboard URL. A pending submission is not public. The organization runs a new release by name as soon as it is pushed; everyone else keeps a public workbench's approved version until a newer one is approved.

`wb unpublish` resolves `org/name` and flips a public workbench back to internal immediately. `--org`, when given, must match the organization in the reference. `--private` was removed: internal is the default, and publish never means internal.

`wb withdraw` lists the named organization's review submissions and deletes the open one for that Workbench only. Both `pending` and `changes_requested` are open. When none is open it exits 1 with `No open review submission for org/name`. It uses the organization in `org/name`; `--org`, when given, must match. Success prints the Workbench and submission id; piped output is `withdrawn`, `org/name`, `submission-id` separated by tabs. It does not unpublish an approved version.

`wb delete org/name` and `wb delete org/name@version` without `--yes` make no HTTP requests and need no login. They describe what would be permanently deleted, that this cannot be undone, and that `--yes` is required. With `--yes`, the CLI resolves the Workbench using its organization's key. Whole-Workbench deletion sends `DELETE /v1/workbenches/:id`, deleting every version and its registry images. Both preview and success say `Its registry images are deleted too.` Success's piped record is `deleted`, `org/name`, `every version` separated by tabs, followed by that notice.

For `org/name@version --yes`, the CLI lists `GET /v1/workbenches/:id/versions`, finds the exact version's id, and sends `DELETE /v1/versions/:id`. A missing version or malformed listing fails before deletion. Both preview and success say `The version's image is deleted unless a later version uses it.` The piped success record is `deleted<TAB>org/name@version`, followed by that notice. The registry refuses version deletion while a run of it is unfinished, when it is the current public version, or when it is the only version. Whole-Workbench deletion is refused while any run of it is unfinished. HTTP 409 messages are printed unchanged and the command exits 1. The organization comes from the reference; `--org`, when given, must match it, including for previews.

Registry reads attach a held key automatically. For `publisher/name`, the key of the organization whose slug matches `publisher` is used; otherwise the default organization's key; otherwise the request is anonymous. There is no CLI search command. Expired keys are never sent, and keys go only to the registry, never to GitHub. A 404 for a publisher you hold no key for suggests `wb login --org <publisher>`. Saved snapshots record their visibility, shown as `internal` by `wb list --saved` (a trailing column in machine output) and `wb view`; `origin.visibility` in `wb view --json` keeps the wire value `private`. `wb upgrade` reuses the same key rule.

## Source and authorization boundaries

Remote `list`, `validate`, `view`, and `smoke` operations are read-only. Public GitHub repositories require no credentials. Private repositories can use `GITHUB_TOKEN` or `GH_TOKEN`; inaccessible private repositories and missing repositories are reported without pretending GitHub distinguishes them.

Environment values never belong in `workbench.yml`. A manifest declares their names and whether they are required; the person or host starting the run provides the values through inherited environment, `--env-file`, or `--env`. Dry runs, saved package metadata, and normalized events do not expose those values.

For the `local` runtime, declared tools must exist on the host. For the `docker` or `e2b` runtime, declared tools and the runner must exist inside the resolved image; host installations do not satisfy the requirement. Only manifest-declared environment values, credential variables for the selected model provider, and the selected runner's private native credential store are bound into the execution environment. `E2B_API_KEY` remains host-only. Secret values do not appear in Docker command arguments or durable Workbench metadata. Preflight failure stops execution before model tokens are spent.

## Stability

Workbench 1.0 promises a scoped stable surface. Within 1.x these do not change incompatibly:

- the spec 1 manifest
- the `wb run`, `wb resume`, and `wb attach` `--json` event stream (`protocol: 0`)
- the `wb wait --json` result and the `wb send --json`, `wb answer --json`, and detached `wb run --json` and `wb resume --json` receipt shapes
- `wb smoke --json`
- the documented exit codes below
- `install.sh` and `wb update`

Everything else may change in a minor version: human-readable output, piped tab-separated output, and other flags and commands. Parse `--json`, never the human renderer.

The run event protocol keeps `protocol: 0` and its schema at `schemas/events/v0`. It is versioned separately from the manifest spec number, and changing it would break existing clients. Within `protocol: 0`, minor versions may add new event types and new optional data fields; existing types and fields keep their meaning. Clients must ignore event types and fields they do not recognize. Spec 0 manifests stay readable by every 1.x engine.

### Anonymous counts

The CLI reports anonymous save and run counts only for registry Workbenches whose publisher organization is one you do not hold a login for, meaning the CLI stores no organization key for that publisher at that registry's API URL. Saves and runs of your own organizations' packages, local paths, GitHub sources, and private versions are never reported. A report carries the immutable version ID, the kind (`save` or `run`), the CLI version, and a timestamp, and no execution content.

Before the first report, the CLI prints once: "Workbench reports anonymous save and run counts for registry Workbenches published by other organizations. Set DO_NOT_TRACK=1 to disable." The only opt-out is the `DO_NOT_TRACK` environment variable set to any non-empty value other than `0`. It suppresses every report and the notice.

### JSON contracts

These are the exact fields of the stable `--json` results. Additive fields may appear in minor versions; existing fields keep their meaning.

**`wb wait --json`** prints one object:

- `session_id`, `run_id`, `state`, `sequence`, `final`, `usage`, `usage_total`, and `pending_requests` are always present.
- `outcome_id`, `error`, `interrupted`, `repository`, and `delivery` are present only when they apply.
- `state` is one of `starting`, `running`, `idle`, `turn_completed`, `completed`, `failed`, `cancelled`, `needs_input`, or `timeout`.
- Each `pending_requests` entry is `{id, kind, sequence, details}`, where `kind` is `permission`, `question`, or `authentication`.
- `usage` is the delta since `--after` (0 by default) and `usage_total` is the run total. Both carry a `kind` of `delta` or `total`, and the token counts and `cost_usd` the runner reported. Optional `cost_unknown: true` marks unread charges in that interval or total; a numeric cost alongside it is a lower bound.

**`wb send --json` and `wb answer --json`** print `{session_id, run_id, input_id, after_sequence, receipt?}` on success. `receipt` is `{version: 1, id, kind, outcome, resolved_at, disposition?, error?}`. A failure prints `{error: {code, message}}`, or `{receipt, error}` when the run rejected the input.

**Detached `wb run --json` and `wb resume --json`** print `{session_id, run_id, input_id, after_sequence}`. A resume may also include `receipt`.

**`wb smoke --json`** prints one NDJSON line per package: `{status, workbench, version, runtime, runner?, tools, authentication?, requirements?, workspaces, docker_engine?, warnings, error?}`.

- `status` is `ready`, `needs-auth`, or `failed`.
- `authentication` is `{ready, model, provider?, route?, authenticated_providers, connect_command?}`.
- `requirements` is `{checked, applied, unchecked}`.
- `error` is `{code, message}`.

A source that cannot be resolved prints `error: <message>` on stderr with no JSON line. `error.code` is `authentication_required` or `smoke_failed`.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. For `wait`: idle, `turn_completed`, or `completed` |
| 1 | Failure |
| 2 | `wait` only: the run needs input |
| 3 | No authenticated model route or runtime credential. Any command can return it, including `run`, `resume`, `attach`, `send`, `smoke`, `build`, `connect`, and `outcome --recover`. `wait` reports such a run as failed (1). |
| 124 | `wait` only: timeout. The run is unchanged |
| 130 | Cancelled or interrupted |

## Specification and documentation

- [SPEC.md](../SPEC.md) defines the Workbench package: spec 1 is the standard and spec 0 is frozen legacy.
- [EXECUTION.md](EXECUTION.md) defines the execution protocol (`protocol: 0`).
- [OUTCOMES.md](OUTCOMES.md) defines portable run results and explicit apply, export, and recovery behavior.
- [SOURCES.md](SOURCES.md) documents reference-engine source and workspace behavior.
- [RELEASING.md](RELEASING.md) documents the versioned binary release process.
- [`schemas/`](../schemas) contains the normative JSON Schemas.

The specification and schemas are the interoperability contract. The CLI is a reference implementation, not the only permitted host.

## Development

The reference CLI uses strict TypeScript, Citty, and Bun. From a clean checkout:

```sh
bun install --frozen-lockfile
bun run check
bun run test:coverage
bun run test:docker
bun run test:docker:sessions
bun run test:e2b
bun run test:e2b:sessions
bun run test:daytona
bun run test:outcomes:harnesses
bun run test:outcomes:browser
bun run build
```

`test:docker` requires a running Docker daemon and network access to pull its pinned fixture image. It exercises the real container boundary; the default test suite uses deterministic provider doubles and does not require Docker. `test:docker:sessions` additionally runs real multi-turn and native-resume probes for OpenCode and Pi. It requires previously connected runner credentials and makes model-provider requests.

`test:e2b` requires `E2B_API_KEY`, builds a real E2B template, exercises remote streaming, PTY input, pending workspace outcomes, original-sandbox result recovery, cross-sandbox credential persistence, and sandbox destruction. `test:e2b:sessions` additionally starts OpenCode in two fresh sandboxes and verifies native session resume. It requires a supported model-provider key and makes model-provider requests.

`test:daytona` runs only when `DAYTONA_API_KEY` is set. It creates a sandbox from a shared snapshot of `debian:bookworm-slim`, which it leaves in place for later runs, runs a command, transfers a file in both directions, follows a background command, requests a preview URL, announces a preview with `wbx` and follows it over the log stream, signs and expires a URL for it, deletes the sandbox, and confirms by listing the run's label that nothing is left. It uses Daytona usage and is skipped unless both `DAYTONA_E2E=1` and the key are set.

`test:outcomes:harnesses` exercises OpenCode and Pi through the public CLI on Local, Docker, and E2B. It requires `OPENROUTER_API_KEY`, a running Docker daemon, and `E2B_API_KEY`. It makes real model-provider requests and verifies tool-created changes in primary and named workspaces, exact binary artifact bytes, link metadata, outcome publication before completion, keyless inspection and export, explicit E2B application, and native context resume. Set `WORKBENCH_OUTCOME_RUNTIMES=local`, `docker`, or `e2b` to run a subset. Docker fixtures build native-runner images by default; existing images containing the corresponding runner may be reused through `WORKBENCH_OUTCOME_DOCKER_OPENCODE_IMAGE` and `WORKBENCH_OUTCOME_DOCKER_PI_IMAGE`. `WORKBENCH_OUTCOME_CLI` may point at an isolated compiled binary to run the same checks against release packaging. These overrides are test-only.

`bun run check` runs type checking, Biome, and the unit and integration suite. The compiled `dist/workbench` binary is self-contained and does not require Bun on the target machine. Distribution builds include the repository license and notice.

Both `workbench` and `wb` are package binary names. Commits use Conventional Commits and are checked by the repository's `commit-msg` hook and CI.

### Embedding engine modules

The reference engine is also a set of modules a host can import. The package `exports` map names them by subpath, and the root export is unchanged:

| Subpath | Contents |
| --- | --- |
| `./manifest`, `./requirements`, `./runtimes/selection`, `./types` | Manifest parsing, requirement checks, runtime selection, and shared types |
| `./events` | The normalized run event protocol |
| `./models` | Model routing over a catalog snapshot, with `ModelRouter.configure` for a runner and a chosen provider route |
| `./outcomes` | Outcome contracts and validation, the `OutcomeSink` interface, `DeclaredOutput`, and `MemoryOutcomeSink` |
| `./outcomes/disk` | The disk outcome store, with quotas and leases, and applying changes to a workspace |
| `./runners/opencode/runner` | `OpenCodeRunner` and `PreparedOpenCodeRunner` |
| `./runners/opencode/skills`, `./runners/context` | `OpenCodeSkillStaging`, which stages skills and native config, and `RunnerContextStaging`, which stages context files |
| `./runners/opencode/*` | The OpenCode adapter, session driver, server client, event translation, and invocation builder |
| `./runners/opencode/progress` | `OpenCodeProgress`, the value a session's `progress()` returns and `restoreProgress` takes |
| `./runners/claude-code/runner`, `./runners/claude-code/adapter`, `./runners/claude-code/config` | `ClaudeCodeRunner`, its session adapter, and `ClaudeCodeConfigStaging`, which stages its config directory |
| `./runners/claude-code/openrouter` | `PLATFORM_OPENROUTER_ACCESS`, the `fetch` and timers `ClaudeCodeRunner` reads OpenRouter charges with |
| `./runners/pi/runner`, `./runners/pi/adapter`, `./runners/pi/config` | `PiRunner`, its session adapter, and `PiConfigStaging` |
| `./runners/claude-code/progress`, `./runners/pi/progress` | `ClaudeCodeProgress` and `PiProgress`, the values their sessions' `progress()` return and the `progress` start option takes |
| `./runners/files`, `./runners/files/disk`, `./runners/files/memory` | The `RunnerFiles` interface and its disk and in-memory implementations |
| `./runtimes`, `./runtimes/contracts` | The runtime registry and the provider contract |
| `./runtimes/missing` | `RuntimeProcessMissingError`, raised when the command a saved handle names no longer exists |
| `./runtimes/daytona` | The Daytona provider, its client interfaces, and `DaytonaApi`, a `fetch`-based client |
| `./runtimes/e2b`, `./runtimes/e2b/contracts` | The E2B provider with its client interface |
| `./runtimes/remote/disk` | `DiskTransfer`, the `RemoteTransfer` that stages through temporary files, for any remote provider |
| `./runtimes/staging` | The `AssetSource`, `RemoteTransfer`, and `NativeStateSink` interfaces, `TransferRules`, `MemoryAssetSource`, `MemoryTransfer`, and byte-array tar and diff helpers |
| `./runtimes/assets`, `./runtimes/assets/disk` | The `AssetSource` interface and `DiskAssetSource` |

Storage and credentials are injected, and the portable modules import none. A host builds `OpenCodeSkillStaging` and `RunnerContextStaging` over its `RunnerFiles` and passes the staging to `OpenCodeRunner` as `skills`, with the model catalog snapshot as `catalog`. The E2B provider reads package and workspace files through an `AssetSource` (`assets`) and takes engine-owned native state from a second one (`local`). It stages and collects through temporary files itself and takes no transfer dependency. The Daytona provider takes everything it touches through its constructor: a `RemoteTransfer` (`transfer`) that packs files and collects changes, an `AssetSource` (`assets`), a `keys` object that answers `key('daytona', environment)`, a `connector` whose `open(key, apiUrl)` returns the `DaytonaClient` for a request's key, and a `clock` that reads the time and waits between retries. `RuntimeRegistry` supplies the system clock. `DaytonaConnector` is the reference connector, built over the `fetch` a host supplies; a host with its own client passes a connector that returns it. Its clients open the toolbox log stream with the platform `WebSocket` constructor and the credential in a request header, as Bun and Node allow, and a host whose `WebSocket` cannot send headers passes the connector a `DaytonaSocket` that opens it instead. `MemoryTransfer` and `DiskTransfer` implement `RemoteTransfer` over the `AssetSource` and `TransferRules` the host constructs them with. Collected content goes to an `OutcomeSink` the caller passes to `collectOutcome`. The CLI passes the disk for all of these. A host passes stores of its own, or the in-memory ones.

Every subpath in the `exports` map is portable except the root and the disk-backed ones: `./outcomes/disk`, `./runners/files/disk`, `./runtimes/assets/disk`, `./runtimes/remote/disk`, `./runtimes/e2b`, and `./runtimes`. A test bundles each portable subpath with `Bun.build` and fails if the output imports `fs`, `os`, `zlib`, `stream`, `child_process`, or any built-in module outside this list, with or without the `node:` prefix. A host must provide `node:path`, `node:crypto`, `node:util`, `node:buffer`, and `node:events`. Today the portable subpaths import only `node:path` and `node:util`, and the rest of what they need is global: web `crypto`, `fetch`, and the Compression Streams API. `./runtimes/daytona` also imports `node:crypto`. The test checks imports in the bundle. It does not run the bundles in another runtime. It also checks that each disk-backed subpath does import a filesystem, process, or compression module, so the list stays accurate. The disk implementations live in those separate subpaths that the CLI wires in, and a portable module never imports one, statically or dynamically.

#### In-memory transfer

`MemoryTransfer` packs each asset into a gzip tar in memory and reads the changes a run made as tar entries, so nothing touches a disk. The changeset matches the disk transfer's entries, statistics, and base digest for the same tree. Its review diff is rendered in TypeScript without `git`: it reads like `git diff`, omits `index` lines, and reports a binary change as "Binary files differ" rather than a patch. Symbolic link modes are not compared, since they carry no meaning. Runner-owned native state, such as a session database, is the host's to keep. Without a third argument `MemoryTransfer` does not copy it out; with a `NativeStateSink` it copies each native state asset out when the runtime collects its outcome or cleans up, as described under native session state below. It never stages native credential storage.

Returned files bypass that in-memory archive. Collection lists regular files, rejects symlinks, and reads sizes and lowercase SHA-256 hashes with `sha256sum`, or `shasum -a 256` when only that tool exists. Without either tool, no returned files are kept and collection adds `outcome_tools_missing`. The optional `OutcomeSink.putRemoteFile(file, open)` receives each file's outbox-relative path, size, hash, and media type in directory-walk order. The sink owns admission, transfer, and retries; each `open()` downloads a fresh stream of the whole file from the sandbox. Stored descriptors become artifacts, and skipped results become collection warnings. A sink without the method, such as `MemoryOutcomeSink`, receives one whole file at a time through `putBytes`. The top-level declaration is read separately with its 1 MiB limit and is never an artifact. Returned files do not share the workspace archive's transfer limit; the sink owns their limits.

#### Native session state

Every runner keeps its native session, such as OpenCode's database, Pi's session files, or Claude Code's config directory, in the session directory it is started with. Without one, OpenCode keeps its database in memory and nothing survives the runtime. To keep a session across sandboxes, add the session directory to the runtime request as a native state asset, `{ path, access: 'read-write', state: true }`, and start the runner with `session: { id, directory: runtime.pathFor(path) }`, adding the `nativeSessionId` the first session reported when resuming. The CLI does the same with its session's native-state directory.

A state asset lands at `/runtime-state/<n>`, outside the temporary `HOME` at `/tmp/workbench-home`.

For a fresh sandbox, the host keeps the state as bytes. Pass a sink as the third argument of `MemoryTransfer`: `putNativeState(hostPath, archive)` receives each state asset's files as a gzip tar, keyed by the asset's host path, during `collectOutcome` or `cleanup`, whichever runs first. The sandbox's synthetic Git baseline is left behind, links are refused, and every path the staging rules protect, such as `.env` files, keys, and files named `credentials`, is dropped, so the archive holds only what staging would send back. Files carry mode `0600`. Before the next run, `await source.unpack(path, archive, rules)` on a `MemoryAssetSource` restores the files beneath the same path, and the asset stages them into the new sandbox before the runner starts, so starting it with the saved `nativeSessionId` resumes the native session. A host with its own `AssetSource` reads the archive with `TarArchive`. A first run with no saved state stages an empty directory, such as `source.directory(path)`. `suspend` copies native state out as `cleanup` does, so a fresh sandbox can resume the session when the kept one has been deleted.

#### Reconnecting after a restart

A remote sandbox outlives the process that created it. Read `sandboxId` from the runtime after `preflight`, and keep it with the native session id and the runner server's password. After a restart, `adopt` binds a new runtime to the running sandbox without uploading anything:

```ts
const runtime = await provider.adopt(request, sandboxId);
await runtime.preflight();
```

`request` must describe the same assets as the original, and the files they name must be unchanged, because the runtime reads them again to record what was staged and recovers each workspace's Git baseline from the sandbox. `preflight` fails when the sandbox does not exist or is in any state other than started, stopped, or archived, and never deletes a sandbox it did not create. A stopped or archived sandbox gets the lease again and is then started, and `preflight` waits until it is started; a started one gets the lease again as it is. When `preflight` fails after `adopt` started a sandbox, the sandbox is stopped again and its lease cleared, so a failed attempt never leaves it running. The lease, the runtime's reported duration, and the lifetime of the runner server's preview URL all count from the moment `adopt` attached, never from when the sandbox was created. `launchService` then attaches to the runner server still listening in the sandbox and leaves it running, or starts one if nothing is listening, as after a stop. Start the session with the same password and the original native session id so it resumes the native session. `cleanup` deletes the sandbox, as for a prepared runtime.

#### Keeping a sandbox for a later run

When a run times out or fails and the host wants to continue it later in the same sandbox, it calls `suspend` instead of `cleanup`:

```ts
await runtime.suspend?.(7 * 24 * 60); // keep the stopped sandbox for 7 days
```

`suspend` stops running commands, copies native state out as `cleanup` does, stops the sandbox, sets Daytona's auto-archive interval to one minute past `keepMinutes` and its auto-delete interval to `keepMinutes` (a whole number, at least 1), and then clears the lease TTL, deleting nothing. Daytona deletes the sandbox once it has been stopped for `keepMinutes`, before it can be archived. The runtime is finished afterwards, as after `cleanup`, and a later `cleanup` deletes nothing. When a step fails, the error names the sandbox and a later `cleanup` deletes it. Keep the sandbox id, the native session id, and the runner server's password, and pass them to `adopt` and the session for the next run. `suspend` is present only on a runtime that can keep its sandbox, so call `runtime.suspend?.(minutes)` and fall back to `cleanup` when it is undefined. A `DaytonaClient` the host supplies must implement `stopSandbox`, `setAutoDeleteInterval`, and `setSandboxTtl` for `suspend`, and `startSandbox` and `setSandboxTtl` for `adopt` to start a stopped sandbox; `setAutoArchiveInterval` is also used when present. These members are optional, so a client without them keeps working and is refused only for those operations. `DaytonaApi` implements all of them.

#### Keeping previews reachable after a run

A Daytona run with an outbox gets the `wbx` helper, so the agent can announce a server it started with `wbx preview <port> --name <name>`. After `preflight`, `runtime.previews` follows the announcements; call `watch` with a listener, `refresh` at each turn end, and `close` when the run's last turn is over:

```ts
runtime.previews?.watch({
    available: async ({ name, port }) => show(name, port),
    warn: (message) => log(message),
});
```

The listener receives `{ name, port }` only, and the CLI publishes the same as `preview.available` without a `url`. A host that wants to show a preview asks for a signed URL when it needs one:

```ts
const signed = await runtime.previewUrl?.(port, 3_600); // { url, token }
if (signed) await runtime.expireSignedPreviewUrl?.(port, signed.token);
```

`previewUrl` mints a new URL with `GET /sandbox/{id}/ports/{port}/signed-preview-url?expiresInSeconds=` on every call and caches nothing. `ttlSeconds` is a whole number from 1 to 86,400. `expireSignedPreviewUrl` revokes one before its time with `POST /sandbox/{id}/ports/{port}/signed-preview-url/{token}/expire`. Both refuse a port that is not a preview this run announced, including the runner server's and Daytona's own ports, and both work while the run is live and while the sandbox lingers. The URL and token are credentials: the engine never logs, prints, or emits them, an error never contains the token, and the host keeps them away from anyone but the person the preview is for. A `DaytonaSandbox` the host supplies needs `signedPreviewUrl` and `expireSignedPreviewUrl` for these, and `follow` for announcements to arrive as they are written; without `follow` they arrive with each `refresh`. `DaytonaApi` implements all three.

When a run that announced at least one preview ends, the host may call `linger` instead of `cleanup`:

```ts
await runtime.linger?.(30); // keep the previews reachable for 30 minutes
```

`linger` stops running commands, including the runner, copies native state out as `cleanup` does, ends the control session, removes the credential files mounted in the sandbox at `/workbench-credentials` (when the request mounted a credential store), and sets Daytona's TTL to `minutes` from now (a whole number, at least 1). The sandbox is not deleted or stopped, so servers the agent started keep running until the TTL destroys it, even if the host is gone. When the credential files cannot be removed, the sandbox is deleted instead and `linger` fails. It refuses a run that announced no preview. While the sandbox lingers:

- `linger(minutes)` again extends it: the TTL is set again, counted from that call.
- `cleanup()` ends it by deleting the sandbox.
- `suspend(keepMinutes)` ends it by stopping the sandbox and keeping it for a later `adopt`.

The engine sets no cap on `minutes` and does not track cost; the host decides how long a sandbox may linger, how often it is extended, and who pays for it. When setting the TTL fails, the error names the sandbox and a later `cleanup` deletes it. A `DaytonaClient` the host supplies must implement `setSandboxTtl` for `linger`. Model credentials that came from environment variables are not files: they leave with the runner's process, but a server the agent started inherited the runner's environment and keeps it while it runs.

Only Daytona has `adopt`, `suspend`, `linger`, and signed preview URLs. E2B keeps its own outcome-recovery state and template lifecycle, so reconnecting there is not offered yet. The CLI calls neither: `wb attach` observes stored events and does not reconnect to a live sandbox.

A session that lost its event stream, or restarted, calls `resumeTurn`:

```ts
await session.resumeTurn(); // the OpenCode session driver
```

It subscribes to events again and reads the session's transcript, so text, tool activity, and usage produced while disconnected are emitted and in order, then it follows the turn until it completes. It covers the turn's steering inputs and their answers. A prompt that is still waiting settles normally. A call made while another is running returns that call's promise, and closing the session ends a running catch-up with an error. The event protocol is unchanged.

Dedupe state lives in the session. `session.progress()` returns an `OpenCodeProgress`, importable from `./runners/opencode/progress`, as plain JSON: the session and the turn it belongs to, the characters emitted per native text part, and the tool calls and usage steps reported. A host saves it as the turn runs, and calls `restoreProgress(saved)` on the session started after a restart, before `resumeTurn()`, so only what the host has not seen is emitted. `restoreProgress` rejects progress saved for another session or another turn. Without it a new session replays the whole turn.

The host must keep the latest value it received, whole, and must not edit, merge, or trim it: a missing id makes the session emit that tool call or usage step again, and a larger count skips text the host never saw. Delivery is exactly once only if the host stores the progress atomically with the events it stored. A value older than the events stored makes the session emit some of them again; one newer skips events the host never stored. Text is counted after the host's `emit` resolves, so an event whose `emit` failed is sent again. Text counts are UTF-16 code units, the unit of a JavaScript string length. A transcript that rewrites text already emitted, rather than extending it, is not sent again: only text past the count is emitted. A catch-up that fails leaves the session failed so a later one can retry, and what it already emitted is not emitted again.

#### Model routing without globals

`ModelRouter` and the runners take the catalog snapshot through their constructors and read nothing else. `ModelRouter.configure` builds a runner's configuration for a chosen provider route, the same one `--connection <provider>` resolves, from the router's snapshot, the runner (its `name` and `connection`, which a `Runner` has), the manifest's `model` block, and the names of the environment variables the host can supply. The route is reached through the runner's own native provider map with an API key, never a sign-in. The CLI composes its registries from `ActiveModelCatalog.activate(snapshot)`, which sets a process-wide snapshot. The `./models` subpath exports that class as `ActiveModelCatalog`. `ModelCatalog` is the CLI's cached subclass and is exported from the package root only. The Docker, E2B, and Daytona providers, `ConnectionInspector`, and workbench inspection read that snapshot, so a host that uses them activates one first. The catalog cache on disk stays in the CLI.

## Project policies

- Use [GitHub Issues](https://github.com/pompeii-labs/workbenches/issues) for reproducible bugs and focused feature proposals.
- Use [GitHub Discussions](https://github.com/pompeii-labs/workbenches/discussions) for authoring questions and open-ended design discussion.
- Read [CONTRIBUTING.md](../CONTRIBUTING.md) before submitting a change.
- Report vulnerabilities privately according to [SECURITY.md](../SECURITY.md).
- Project decisions and maintainership are described in [GOVERNANCE.md](../GOVERNANCE.md) and [MAINTAINERS.md](../MAINTAINERS.md).
- Participation is governed by [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md).

## License

The source code, schemas, conformance fixtures, specification, and documentation in this repository are licensed under the [Apache License 2.0](../LICENSE) unless a file states otherwise. Workbench packages published by other projects are independent works and remain subject to the licenses chosen by their publishers.
