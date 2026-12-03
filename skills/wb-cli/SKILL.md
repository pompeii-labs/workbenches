---
name: wb-cli
description: Install, set up, and troubleshoot the Workbench CLI (`wb`). Use when `wb` is missing or outdated, when a Workbench run fails preflight (no authenticated route, missing runner or tool, missing E2B or Daytona key, image problems), when configuring authentication with `wb auth`, when setting up or fixing a workbenches.dev worker (`wb worker`), or when you need the exact command, flag, output format, or exit code for `wb`.
license: Apache-2.0
---

# wb CLI

`wb` (also installed as `workbench`) is the reference engine for Workbenches: versioned packages of instructions, model, runner, skills, tools, and runtime that do one class of expert work. You drive it; the person you work for owns the credentials and pays for runs.

## Install and update

```sh
wb --version
```

If that fails, ask the person before installing it. macOS and Linux on arm64 or x64; no Windows. Download the official installer, read it, then run it:

```sh
curl -fsSL https://workbenches.dev/install.sh -o wb-install.sh
sh wb-install.sh
```

The installer verifies a SHA-256 checksum, writes `workbench` and a `wb` symlink to `$XDG_BIN_HOME` when set, else `~/.local/bin` (override with `sh wb-install.sh --bin-dir DIR` or `WORKBENCH_INSTALL_DIR`), never uses `sudo`, and never edits shell startup files. `~/.local/bin` is often not on `PATH`. For the current shell run `export PATH="$HOME/.local/bin:$PATH"`. To make it permanent, tell the person to add that line to their shell profile (`~/.zshrc` or `~/.bashrc`) instead of editing it yourself.

The default installs the newest stable release; `--version` pins any version, prereleases included.

The CLI reports anonymous save and run counts, but only for registry Workbenches published by an organization the person holds no login for. Own organization packages, local paths, GitHub sources, and private versions are never reported. A one-time notice appears before the first report, and `DO_NOT_TRACK=1` disables reporting.

`wb update --check` reports a newer release; `wb update` replaces the binary in place. `wb upgrade` is different: it refreshes saved Workbench packages, not the CLI.

## The runner must exist

`wb` does not ship a model harness. Every Workbench names a runner, and the runner must be installed where the run happens: on the host for the `local` runtime, inside the image for `docker`, `e2b`, and `daytona`.

- `opencode`: as root, `npm install -g opencode-ai`, OpenCode 1, the supported default. As a non-root user that fails on the global prefix; use `npm install -g --prefix ~/.local opencode-ai`, which installs to `~/.local/bin`. The `@opencode/cli` package installs OpenCode 2, which is experimental.
- `pi`: `npm install -g @earendil-works/pi-coding-agent` (as non-root, add `--prefix ~/.local`).
- `claude-code`: as root, `npm install -g @anthropic-ai/claude-code`. As a non-root user, `npm install -g --prefix ~/.local @anthropic-ai/claude-code`.

`wb` finds the runner by looking up its CLI on `PATH` (`opencode`, `pi`, or `claude`), so a non-root install must put `~/.local/bin` on `PATH`, as above.

Missing runner on the host: `Runner CLI is unavailable: opencode. Install opencode and rerun this command.` Missing tool: `Required CLI tool is unavailable: <tool>`.

## First run, safely

```sh
wb list owner/repository          # packages a repo publishes under .workbenches/
wb save owner/name --as expert     # save a registry Workbench (org/name)
wb view expert                    # runner, model routes, runtimes, auth readiness
wb smoke expert                   # prepare runtime, check runner, tools, auth
wb run expert --task "..." --final
```

`run` accepts only a saved alias. Save registry packages as `org/name` (a bare name is not a registry reference), GitHub packages with `wb save https://github.com/o/r --name <pkg> [--ref <ref>]`, and local packages by path. Internal registry packages need `wb login --org <org>` first.

`smoke` makes no model request. On `local` and `docker` it is free. **On `e2b` and `daytona` it creates a real, billable sandbox.** `run`, `resume`, and `send` spend model tokens, and sandbox time on cloud runtimes. Say what a command will spend before running it on the person's behalf.

## Model credentials

A manifest names a model (`lab/model`) and optionally ordered provider `routes`. Authentication has two kinds, native runner sign-in and provider keys. With no override the run resolves them inside the runtime in this order:

1. An existing native sign-in that covers the model, on local or Docker.
2. An available provider key in model-maker, OpenRouter, then declared-route order, restricted to allowed routes. An inherited key wins over a saved key.

Keys come from the environment of the `wb` process, plus `--env-file FILE` and `--env NAME=value`. Each provider has fixed variable names, for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`, `XAI_API_KEY`, `MISTRAL_API_KEY`, and `AI_GATEWAY_API_KEY` (Vercel). After a route is chosen, other providers' keys are stripped from the run. `wb view <alias>` shows each route and which one is ready.

`--auth native` requires native sign-in; `--auth <provider>` requires that provider's key. Neither falls back. The reference CLI uses keys only on E2B and Daytona; native sign-in there is a feature of the optional workbenches.dev service. See [references/auth.md](references/auth.md).

`wb auth key <provider>` saves a private key through a hidden prompt or explicit `--stdin`; `--remove` removes it. `wb auth status [alias]` explains availability without values. `wb auth signin <runner>` drives native login ahead of a task, on local or inside Docker with `--runtime docker --workbench <alias>`. A run reporting `needs_auth` accepts `native`, its one-time code when requested, or `retry` through `answer`. The request expires after 30 minutes. Never answer with a provider key or password. Fresh sign-ins require the person's participation.

Never print, `cat`, or echo a key or an env file to check for it. Check by variable name only, for example `test -n "$OPENAI_API_KEY" && echo set`.

## Runtimes

A Workbench declares the runtimes it supports; the first is the default. Choose another with `--runtime` on `run`, `smoke`, and `build`. A resumed session keeps its runtime.

| Runtime | Needs |
| --- | --- |
| `local` | The runner and tools on the host. Edits land in the working tree. |
| `docker` | A Docker-compatible CLI and daemon. The image holds runner and tools. Edits land in the mounted workspace. |
| `e2b` | Host environment `E2B_API_KEY`. Edits come back as a pending outcome. |
| `daytona` | Host environment `DAYTONA_API_KEY`. Only the `linux` class runs today. Published images only. Edits come back as a pending outcome. |

Provisioning keys never enter the sandbox and are not model-catalog providers for `wb auth key`. Model-provider names and availability can be checked with `wb auth status` without values.

A Workbench that declares host Docker access needs `--allow-host-docker` on every `run`, `smoke`, and `resume`. That grants effective administrative access to the host's Docker daemon. Only the person can authorize it; never add the flag on your own initiative.

## Workers (workbenches.dev, optional)

A worker connects a machine to workbenches.dev as a self-hosted runner: runs started there, from the API or `mcp.workbenches.dev`, execute on that machine instead of a hosted sandbox. Nothing else in `wb` needs it. macOS and Linux only.

```sh
wb login [--org acme]                    # first, on the worker and on every member's machine
wb worker start --name mini [--org acme] [--runtimes docker,local] [--slots 2]
wb worker status [--json]
wb worker logs [-f]
wb worker stop [--now]
wb worker remove [--now]
```

- **There is no sandbox.** Every run, local or docker, executes as the machine's account, so anyone who runs there can read what that account can, other members' sign-ins included. A worker is personal to the person who started it until they share it with their organization on workbenches.dev. Say this before setting one up, and prefer a machine set aside for the work. Starting a worker lets workbenches.dev run code on the machine: it is the person's decision.
- `start` registers the machine, makes the caller its owner, and installs a background service (a launchd agent on macOS, a systemd user service with lingering on Linux) that keeps running after SSH ends.
- **The service keeps the `PATH` of the shell that ran `start`.** Install every runner and every tool the Workbenches declare (for example `xcodebuild`, `xcodegen`, `gh`) on that `PATH` before `start`. A tool added later is found only after `wb worker stop` and `wb worker start`; `stop` waits for active runs, so ask before restarting someone's worker.
- **Runtimes:** `docker` is offered when Docker is reachable at start and runs the Workbench's own image; `local` is always offered and uses the machine's own tools, with the starting member's directory as home. A run goes to the first runtime its Workbench declares that the worker offers. `--runtimes docker` turns local runs off. The worker refuses a run whose `requirements` the machine does not meet.
- **Sign-ins:** the account's own runner logins, `gh`, git configuration, and `docker login` never reach a run. Auth resolves inside the worker like a local run. Each member's native logins stay in their folder, mounted into Docker when used. Workers never save model keys; organization secrets arrive with the run. `needs_auth` events and answers use the run's existing event and command channels, with only the link, code requirement, optional device code, and answer crossing for sign-in.

Worker errors and fixes are in [references/troubleshooting.md](references/troubleshooting.md).

## Output and exit codes

For scripts and agents:

- `run`, `resume`, `attach`: `--final` prints only the final answer; `--json` streams NDJSON events (`protocol: 0`). They cannot be combined.
- `run --detach` prints a session id, or a JSON receipt with `--json`.
- `wait`, `send`, `answer`, `ps`, `view`, `build`, `outcome`, `smoke` take `--json`.
- Piped output of other commands is tab separated and not a stable contract.

Exit codes: `0` success; `1` failure; `2` `wait` stopped on a pending input; `3` no authenticated model route or runtime credential (including `run`, `resume`, `attach`, `send`, `smoke`, `build`, `auth`, and `outcome --recover`; `wait` reports such a run as failed, 1); `124` `wait` timed out (the run continues); `130` cancelled or interrupted.

The full command reference, state locations, and environment variables are in [references/commands.md](references/commands.md). Every common failure with its fix is in [references/troubleshooting.md](references/troubleshooting.md).
