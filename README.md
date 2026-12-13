<p align="center">
  <img src="./assets/brand/workbench-mark-woodcut.png" alt="Workbench" width="220">
</p>

# Workbench

[![CI](https://github.com/pompeii-labs/workbenches/actions/workflows/ci.yml/badge.svg)](https://github.com/pompeii-labs/workbenches/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/pompeii-labs/workbenches)](https://github.com/pompeii-labs/workbenches/releases)

**Package expert AI environments and run them anywhere.**

A Workbench is a versioned, executable expert environment: the instructions, skills, tools, runtime, harness, and model configuration a project's maintainers use, packaged once. Every compatible run starts prepared instead of rebuilding that context from scratch.

## Evaluate a Workbench

Start with `wb eval init .#core` to scaffold a spec 2 eval set in a local source package, then run `wb validate`. Preview with `wb eval <saved-alias> --dry-run`, then use `--yes` to prove cases, run setups and grade their finished work to a verdict. `--trials`, `--parallel`, and `--max-cost` override eval defaults; the cap counts agent and judge API spend, not subscription estimates. Results checkpoint after each attempt. Use `wb eval show [id]` to inspect answers, `wb eval open <id> --case <name> --setup <name>` to restore work, and `wb eval rm <id> --yes` to remove it. `--calibrate` proves examples without agents; judge checks still call the judge. `--json` emits one result document. Spec 1 behavior and statistics remain unchanged. See [EVALS.md](EVALS.md) for both eval formats.

For a pushed version, `wb eval org/name@version --cloud --max-cost 20 --yes` plans and follows an eval on workbenches.dev using `wb login`. Ctrl-C stops watching, not the eval. Use `wb eval show wbe_...`, `wb eval show wbe_... --failures`, `wb eval open wbe_... --case <name> --setup <name>` and `wb eval cancel wbe_...` to inspect, restore work or stop it. Local and cloud history remain separate.

## Install the skills

The first step is to give your coding agent the Workbench skills. Your agent then installs and drives `wb` for you.

```sh
npx skills add pompeii-labs/workbenches
```

This installs four skills:

- `wb-cli`: install `wb`, connect credentials, and run, resume, and supervise Workbenches
- `wb-subagents`: delegate bounded, checkable work to a Workbench and collect the result
- `wb-authoring`: author, review, and trial a spec 1 Workbench package, gate first
- `wb-publishing`: push a Workbench to your organization and submit it for public review

## Or install the CLI directly

Native binaries are available for macOS and Linux on arm64 and x64.

```sh
curl -fsSL https://workbenches.dev/install.sh | sh
```

The installer verifies the release checksum and creates `workbench` and `wb` commands in `$XDG_BIN_HOME` when it is set, else `~/.local/bin`. It does not invoke `sudo` or edit your shell startup files. The default is the newest stable release; `--version` pins any version, prereleases included, for example `curl -fsSL https://workbenches.dev/install.sh | sh -s -- --version 1.0.0`. Flags passed through a pipe need `sh -s -- --bin-dir DIR`.

```sh
wb --version
wb update --check
```

## Why Workbenches

Models are generalists. Projects are not. Every time a general-purpose agent enters an unfamiliar codebase, it spends time and tokens rebuilding architecture, conventions, tooling, and operating procedures the maintainers already know. A Workbench packages that knowledge once.

**Same model, same spend: 36 working results with Workbenches, 20 without.**

| Task area | OpenCode alone | OpenCode + Workbench |
| --- | --- | --- |
| Ship a Godot game | 5 of 10, $0.45 each | **9 of 10, $0.19 each** |
| Build on Lux | 5 of 10, $0.80 each | **9 of 10, $0.47 each** |
| Zero-downtime migration | 4 of 10, $0.61 each | **8 of 10, $0.32 each** |
| Make it fast | 6 of 10, $0.31 each | **10 of 10, $0.22 each** |
| All 8 tasks | 20 of 40, $10.59 total, $0.53 each | **36 of 40, $10.64 total, $0.30 each** |

Both sides run the same agent (OpenCode 1.18) on the same model (`openai/gpt-5.6-terra`); the only difference is the Workbench. Eight tasks, two per row, five trials per task and side, identical requests and starting projects, graded by scripts that run the result. Cost per pass includes failed trials. Lux is our own database. Plain OpenCode was cheaper per pass on two of the eight tasks. Tasks, every failure, caveats, and how to reproduce: [workbenchmarks](https://github.com/pompeii-labs/workbenchmarks/blob/main/METHODOLOGY.md).

A Workbench can run in your current directory, inside Docker, in an E2B or Daytona sandbox, or against an isolated GitHub checkout. The package belongs to its author, and the user brings their own model and runtime credentials. Runs execute through the selected harness, not a hosted Workbench agent service. The CLI downloads and caches model-routing metadata; first use requires an internet connection, and subsequent commands can use cached metadata if that service is unavailable.

Spec 1 is the Workbench standard; spec 0 is frozen legacy that engines still read. The spec 1 manifest, the `run`/`resume`/`attach --json` event stream, the `wait --json` result, `send`/`answer --json` receipts, detached `run`/`resume --json` receipts, `smoke --json`, exit codes, `install.sh`, and `wb update` are covered by the 1.0 [stability promise](docs/REFERENCE.md#stability). Everything else may change in minor versions.

The CLI reports anonymous save and run counts, but only for registry Workbenches published by an organization you do not hold a login for. Packages from your own organizations, local paths, GitHub sources, and private versions are never reported. A one-time notice appears before the first report. Set `DO_NOT_TRACK=1` to disable reporting entirely.

## Quick start

### Save and inspect your first Workbench

Browse the [registry](https://workbenches.dev/workbenches) for published Workbenches. Replace the example reference below with a package you want to use:

```sh
wb save publisher/core --as project-core
wb view project-core
```

Inspecting the package shows its model, runtime, instructions, skills, and requirements. Install its declared runner before continuing; saving or inspecting it does not start an agent.

### Connect and run

```sh
wb connect project-core
wb smoke project-core
```

Choose an authentication method for the package's model provider. Workbench uses the package's harness, model, and runtime rather than asking you to configure a different environment. `smoke` checks that the runtime, harness, authentication, and declared tools are ready. It makes no model request, but on E2B and Daytona it creates a billable sandbox.

From the project directory you want the agent to inspect, run:

```sh
wb run project-core --task "Explain this repository's architecture. Do not change files." --final
```

This starts a real model run and prints its final response. It uses your provider credentials and billing. For multi-turn work, start with `--detach`, observe with `wb wait`, and continue with `wb send`. Bare `wb` displays command help.

To author a package, scaffold it with `wb init` and edit it with your own agent; see [Create a Workbench](#create-a-workbench) below.

Runtime credentials are configured separately. For example, save an E2B API key once with:

```sh
wb connect --runtime e2b
```

An inherited `E2B_API_KEY` still overrides the saved value for a single process. Daytona works the same way with `wb connect --runtime daytona` and `DAYTONA_API_KEY`.

### Other package sources

Save a registry publication, a package from GitHub, or a local package before running its alias. The following are example references; replace them with your own:

```sh
wb save publisher/core --as project-core
wb save https://github.com/owner/repository --name core --as project-core-git
wb save ./.workbenches/core --as project-core-local
wb run project-core "Explain this repository's architecture"
```

Use `--final` when you only want the final response or `--json` for normalized NDJSON events:

```sh
wb run project-core --task "Review this migration" --final
wb run project-core --task "Review this migration" --json
```

Remote saves are frozen until `wb upgrade`. Local saves are live: each new run reads the registered absolute package directory. Every session captures its own package bytes, so resumed sessions keep their original package even after edits, upgrades, or removal. `run` accepts saved aliases only; `--dir` and `--repo` select the work target, never the package source. `wb login` connects one organization per approval, so run `wb login --org <slug>` for each you push from, then manage them with `wb org list`, `wb org use <slug>`, `wb whoami`, and `wb logout [--org <slug>]`.

Coding agents can use `mcp.workbenches.dev` for work on workbenches.dev, including work assigned to self-hosted workers.

### Share with your team, then publish

Every organization workbench is internal until you publish it. `wb push` stores a new version under `organization/<manifest-name>`; only your organization's members and keys can see it. Teammates save it with `wb save`, using the held key for `org` automatically (`wb login --org <org>` first; without the key an internal workbench reports as missing):

```sh
wb push .#core                 # stores acme/core@<version>, internal
wb image push core-local acme/core@1.2.0 # push the stored version's image once
wb save acme/core               # teammates: save the internal workbench
wb publish acme/core           # submit the newest stored release for public review
wb unpublish acme/core         # make a public workbench internal again
wb withdraw acme/core          # withdraw its open review submission
wb delete acme/core            # preview irreversible deletion of every version
wb delete acme/core@1.2.0 --yes # delete one version and its unused image
wb delete acme/core --yes      # delete the Workbench, every version, and its images
```

Each push needs a higher manifest version than the last and stays internal, even for a public workbench. `wb publish org/name` submits the newest stored release for review; `--version` names it exactly and fails if a newer release exists. Publishing is the one act that makes a version public, and it always goes through review. Saved internal workbenches show as `internal` in `wb list --saved` and `wb view`.

For a local runtime image, declare `images.workbenches.dev/acme/core:1.2.0` in the manifest, push version `1.2.0` with `wb push`, then run `wb image push core-local acme/core@1.2.0`. The CLI resolves that exact stored version before exporting or uploading, reuses existing blobs, uploads missing blobs in bounded chunks, and prints the manifest's image reference. Each version's tag can receive an image once. Tags replace every version character outside `[A-Za-z0-9._-]` with `_`, so `1.0.0+build.7` becomes `1.0.0_build.7`. A version may name only its own Workbench's registry repository, with its own tag or an earlier version's tag. Registry refusals pass through unchanged. The organization comes from `org/name@version`; `--org`, when given, must match. The old image `--as` and `--tag` flags fail before any request with the new command form.

`wb withdraw org/name` withdraws an open review submission (`pending` or `changes_requested`), or fails with a clear message when none is open. It uses the organization in `org/name`; `--org`, when given, must match.

`wb delete org/name` and `wb delete org/name@version` preview irreversible deletion without making HTTP requests. Add `--yes` to delete either the whole Workbench with every version and its registry images, or just the named version. A version's image is deleted unless a later version uses it. Version deletion is refused for unfinished runs, the current public version, or the only version. Whole-Workbench deletion is refused while any run of it is unfinished. Registry 409 messages are printed unchanged. `--org`, when given, must match the reference, including for previews.

### Self-hosted workers for workbenches.dev

If you run Workbenches on [workbenches.dev](https://workbenches.dev), `wb login` and then `wb worker start --name <name>` connects this machine to it as a self-hosted runner: runs you start there execute here instead of in a hosted sandbox. A worker is yours alone until you share it with your organization. Each member connects their own runners on it from any machine with `wb connect --worker <slug> <runner>`. This needs a workbenches.dev account; nothing else in `wb` depends on it. See [Workers](docs/REFERENCE.md#workers).

## What is in a Workbench?

A Workbench is a small, versioned package owned by a project or expert:

```text
.workbenches/
  core/
    workbench.yml
    instructions.md
    skills/
```

Its manifest selects the harness, model policy, runtime, instructions, skills, tools, integrations, and environment requirements for the work:

```yaml
spec: 1
version: 0.1.0

name: core
description: Understand, review, and improve this project.

runner: opencode
model:
  id: openai/gpt-5.6-sol

instructions: ./instructions.md

requirements:
  os: [linux, macos]
  cpu: 4
  memory_gb: 8

runtimes:
  local: {}
  docker:
    image: ghcr.io/example/core:0.1.0
```

The Workbench engine reads this manifest; the underlying harness does not. The engine validates the package, prepares the runtime, checks its requirements, and translates the portable configuration into the harness's native interface.

A spec 1 Workbench states what its environment must satisfy in `requirements` and lists every runtime it supports in `runtimes`. The first runtime is the default, and `wb run --runtime docker` picks another. Spec 0, with its single `runtime` field, is frozen legacy that engines still read.

The format can package:

- maintainer-authored instructions
- a harness and model policy
- portable, on-demand skills
- required CLI tools
- remote MCP integrations
- environment variable requirements without secret values
- named workspaces for multi-repository work
- a local, Docker, E2B, or Daytona runtime and image

Workbench is not a model, agent harness, task planner, or hosted orchestration service. It is the portable expert environment those systems can execute.

Read the [specification](SPEC.md) for the complete manifest. The run event protocol keeps `protocol: 0` and its schema at `schemas/events/v0`. It is versioned separately from the manifest spec number, and changing it would break existing clients.

## Run against a GitHub repository

Any compatible Workbench can operate on an isolated checkout without touching your local project:

```sh
wb run project-core \
  --repo owner/project \
  --ref main \
  --task "Audit authentication and open a draft PR with any fixes"
```

Repository access uses `GH_TOKEN`, then `GITHUB_TOKEN`, or your existing `gh auth login`. Workbench resolves the exact starting commit and prepares the checkout in managed session storage; it does not upload or synchronize your current directory.

For Docker, E2B, and Daytona repository runs, the engine supplies `git` and `gh` even when the Workbench image does not (on Daytona, an image without `git` and `gh` needs a root user or passwordless `sudo`). The agent uses the normal Git and GitHub CLI rather than a custom PR tool, and the engine does not silently publish work when a run ends.

## Use Workbenches as subagents

Long briefs do not need to be crammed into shell arguments. Start a detached run from a file, wait for a result, and continue the same native agent session when needed:

```sh
wb run project-core --task-file ./brief.md --detach --json
wb wait wb_... --timeout 120 --json

wb send wb_... --task-file ./followup.md --json
wb wait wb_... --run --after 42 --timeout 120 --json
```

Each command returns correlated session and run IDs. Sequence cursors belong to one run, so wait on the `run_id` and `after_sequence` returned by the command you just issued.

The `wb-subagents` skill, in [`skills/wb-subagents`](skills/wb-subagents/SKILL.md), teaches a coding agent to delegate through `wb` from any project. Install it alone, globally, with:

```sh
npx skills add pompeii-labs/workbenches --skill wb-subagents -g
```

The other skills are `wb-cli`, `wb-authoring`, and `wb-publishing`; `npx skills add pompeii-labs/workbenches` installs all four.

## Create a Workbench

Scaffold a package from your repository, then edit its manifest, instructions, and supporting files with your own agent. Authoring needs no workbenches.dev account:

```sh
wb init core
```

Verify the edited package before running it:

```sh
wb validate .#core
wb smoke .#core
```

## Keep the results

Disposable runtimes can return three kinds of durable result:

- **changesets** for workspace edits with an explicit apply boundary
- **artifacts** for reports, screenshots, images, and other files
- **links** for external results such as pull requests

Agents use their ordinary filesystem tools to write requested deliverables to a run-specific outbox. Workbench collects those files before destroying the runtime:

```sh
wb outcome wbo_...
wb outcome wbo_... --export ./result
wb outcome wbo_... --apply
```

Local and Docker edits already live in mounted host directories. E2B and Daytona changes remain pending until you explicitly apply them. Inspecting or exporting an outcome does not require another model turn or a live sandbox.

See [Returned results](docs/OUTCOMES.md) for the complete contract.

## Supported today

| Surface         | Reference engine support                                |
| --------------- | ------------------------------------------------------- |
| Harnesses       | OpenCode, Pi, and Claude Code                           |
| Runtimes        | Local, Docker, E2B, and Daytona                         |
| Interaction     | Terminal UI, one-shot, detached, and resumable sessions |
| Inputs          | Text and supported image attachments                    |
| Results         | Changesets, artifacts, and links                        |
| Repository work | Isolated GitHub checkout with native `git` and `gh`     |

Workbench preserves the capabilities each harness actually exposes rather than inventing a common protocol they cannot honor. The [runner capability table](docs/EXECUTION.md#reference-runner-adapters) lists each harness's runtimes, steering, MCP support, sign-in, and verified versions.

## Runtime boundaries

### Local

Local Workbenches run directly on the host in the selected directory. Declared access is checked before launch, but local execution is not an operating-system sandbox.

### Docker

Docker Workbenches run in their declared image. The package is read-only, the workspace is mounted with its declared access, and runner credentials that Workbench manages live in a private volume. Host Docker access requires a manifest declaration and an explicit `--allow-host-docker` grant on every run.

### E2B

E2B Workbenches use a reusable template built from the declared image and a fresh sandbox for each execution. Only declared assets are staged; secret-bearing files, dependency trees, and Git metadata are excluded from workspace upload. Remote changes return as pending outcomes instead of silently synchronizing back to the host.

The E2B control key remains on the host. Harness credentials are staged only for the selected harness and synchronized back during orderly cleanup. Treat the sandbox provider and image as part of the credential trust boundary.

### Daytona

The reference engine creates a fresh Daytona sandbox from a named snapshot of the entry's published `image` for each execution (`runtimes.daytona` requires `class`; `image` is optional in the schema, but the reference engine cannot prepare an entry without a published `image`, and there is no fallback to another runtime's image), using the same staging rules and pending outcomes as E2B. The engine does not build Workbench-local Dockerfiles on Daytona yet, although Daytona itself can build from a Dockerfile. The engine supports the `linux` class and multi-turn sessions; the CLI does not provide interactive native sign-in or sandbox recovery. The Daytona key stays on the host, and model credentials come from the runner store saved by `wb connect`, inherited provider variables, or `--env-file`.

## Command overview

```sh
wb                         # show command help
wb list                    # list saved Workbenches
wb view project-core       # inspect configuration and readiness
wb validate project-core   # validate a package
wb smoke project-core      # preflight, no model request
wb run project-core --task "Review this project"
wb ps                      # list active and resumable sessions
wb status                  # live progress of active and recent runs
wb worker start            # self-hosted worker for workbenches.dev
wb send wb_... "Check the rollback too"
wb resume wb_... --task "Run the checks"
wb outcome wbo_...         # inspect returned results
wb upgrade                 # update saved Workbench packages
wb update                  # update the CLI
```

Run `wb <command> --help` for command-specific options.

## Documentation

- [CLI and execution reference](docs/REFERENCE.md)
- [Workbench package specification](SPEC.md)
- [Execution protocol](docs/EXECUTION.md)
- [Outcome contract](docs/OUTCOMES.md)
- [Source and workspace behavior](docs/SOURCES.md)
- [Benchmarks](https://github.com/pompeii-labs/workbenchmarks): the same requests with and without a Workbench, graded by running the result, and how to reproduce them
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

The specification and schemas are the interoperability contract. This repository contains the TypeScript reference engine, not the only permitted Workbench host.

## Development

```sh
bun install --frozen-lockfile
bun run check
bun run build
```

See the [complete reference](docs/REFERENCE.md#development) for Docker, E2B, real-harness, and release test suites.

## License

Workbench is licensed under the [Apache License 2.0](LICENSE).
