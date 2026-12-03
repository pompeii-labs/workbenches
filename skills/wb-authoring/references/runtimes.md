# Runtimes, requirements, and images

Write the newest spec your installed `wb` supports: `wb init` scaffolds it and `wb validate` rejects anything else.

## Declaring runtimes

```yaml
runtimes:
  docker:
    image:
      build: ./Dockerfile
      context: .
  e2b:
    image: images.workbenches.dev/acme/game-tools:1.4.0
  daytona:
    class: linux
    image: images.workbenches.dev/acme/game-tools:1.4.0
  local: {}

requirements:
  os: [linux]
  cpu: 4
  memory_gb: 8
```

- The first entry is the default. Consumers pick another with `--runtime`.
- `local: {}` runs on the host: the runner and every tool must be installed there, and `local` takes no image. Declare it only when host execution is intended.
- `docker` and `e2b` require `image`: a published reference, or `{build: <package-relative Dockerfile>, context: <dir>}` to build from the package.
- `daytona` requires `class` (only `linux` runs today). `image` is optional in the schema, but the reference engine prepares Daytona sandboxes only from a published `image`, made into a named snapshot. The engine does not build Workbench-local Dockerfiles on Daytona yet, although Daytona itself can build from a Dockerfile, and does not fall back to the docker image. workbenches.dev does build it: when a pushed version's `daytona` runtime declares `image: { build, context }`, the registry builds the image in the cloud under the organization's daily build limit, and that version's cloud runs use it.
- `requirements` (all optional): `os` (`linux`, `macos`, `windows`), `arch` (`x64`, `arm64`), `cpu`, `memory_gb`, `disk_gb`, `gpu`. Declare only what the work truly depends on. `local` compares them with the host; `docker` turns cpu and memory into container limits; `daytona` sizes the sandbox from them, and gives an undeclared `cpu` or `memory_gb` 2 vCPU and 4 GiB. A runner server alone uses most of a GiB, so declare `memory_gb` when the work builds, installs dependencies, or runs a browser or game. `gpu: true` runs on `local` when the host has a GPU that `nvidia-smi` (Linux) or `system_profiler` (macOS) lists, and on `docker` when the daemon has the NVIDIA container runtime, never on Docker for Mac; `e2b` and `daytona` refuse it.
- `docker: {engine: {mode: host}}` under the docker runtime asks for the host's Docker daemon. Consumers must pass `--allow-host-docker` on every run. Use it only when the work must run containers itself.

## On a workbenches.dev worker

A team can send a run to its own machine, a worker, instead of a hosted sandbox. The worker runs `local` on the host or any image entry (`docker`, `e2b`, `daytona`) as one Docker container from that image, pulled or built from the package's Dockerfile, whichever the manifest declares first that the worker offers. What that means for the package:

- `requirements` are checked against the worker's machine before the run is accepted. Declare `os: [macos]` for work that needs Xcode, so the run never lands on a Linux worker.
- `local` on a worker uses the tools installed on that machine. Declare every one in `tools` so a missing one fails preflight by name instead of mid-run.
- A worker refuses a package that declares an engine-owned variable name (`PATH`, `HOME`, `TMPDIR`, `XDG_*`, `DOCKER_*`, `GIT_*`, `WORKBENCH_*`, `BUN_*`, `NODE_OPTIONS`, GitHub tokens, runner sign-in locations). Name variables for the work, such as `GAME_API_URL`.
- Docker on any host refuses declared names its own CLI reads (`DOCKER_*`, `BUILDKIT_*`, `BUILDX_*`, `COMPOSE_*`, `XDG_*`, `HOME`, `PATH`, `TMPDIR`).

## What happens at run time

| Runtime | Workspace | Edits | Notes |
| --- | --- | --- | --- |
| `local` | The host directory | Written in place | Host tools and credentials. |
| `docker` | Mounted at `/workspace` (rw); package at `/workbench` (ro); named workspaces at `/workspaces/<name>` | Written in place | Read-only root, `/tmp` tmpfs, `HOME=/tmp/workbench-home`, host uid and gid. Preflight has no network. |
| `e2b` | Staged in the sandbox | Pending outcome until `wb outcome --apply` | Fresh sandbox per run, 60 minute limit, 512 MiB transfer each way. Template built from the image and cached by tag. |
| `daytona` | Staged in the sandbox | Pending outcome until `wb outcome --apply` | Published image only, 60 minute limit, model keys from env only. |

## The image contract

Every image used by `docker`, `e2b`, or `daytona` must:

1. **Contain the runner** at a pinned version: `npm install -g opencode-ai@<version>` for OpenCode 1 (1.18 or 1.19), the supported default; `@opencode/cli@<version>` for OpenCode 2 (2.2.2 or newer), which is experimental; `@earendil-works/pi-coding-agent@<version>`; or `@anthropic-ai/claude-code@<version>`. Nothing can be installed at run time.
2. **Contain every tool the manifest declares** in `tools`, on `PATH`.
3. **Contain GNU `tar`** (with `--null` support) for `e2b` and `daytona`, which stage files with it. They also track the workspace with `git`, and `--repo` runs use `gh`: the engine installs either one when the image lacks it, which needs a package manager and root or passwordless `sudo`. Ship them in the image to skip that install.
4. **Run as any numeric user.** The engine runs as the host's uid. Never rely on `USER`, a home directory, or files owned by root being writable.
5. **Tolerate a read-only root filesystem.** Install everything under `/usr/local`, `/opt`, or other system paths at build time, world-readable (`chmod -R a+rX`). Writable state lives only under the engine's temporary `HOME` and `/tmp`. Point caches (npm, pip, browsers) at `HOME` or bake them into the image.
6. **Expect `/tmp` and `HOME` to be non-executable** in Docker: binaries must come from the image, not be downloaded and run at run time.
7. **Pin every version**, including test tooling that must match the image. A caret range (`@playwright/test@^1.60`) re-resolves to a newer release than the browsers baked into the image and breaks every test.
8. **Say why each dependency exists**, in a comment above it, and state the contract in the Dockerfile header so the next author does not break it.

A minimal OpenCode image:

```dockerfile
# Runtime image for <name>. Runs as any numeric user with a read-only root:
# everything installs at build time, world-readable; state lives under HOME.
FROM node:22-bookworm-slim

ARG OPENCODE_VERSION=<pinned version>

# git and GNU tar: e2b and daytona stage the workspace with them.
# ca-certificates and curl: HTTPS from the runner and tools.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git tar ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# The runner: OpenCode 1. For experimental OpenCode 2, install @opencode/cli instead.
RUN npm install -g opencode-ai@${OPENCODE_VERSION} \
    && chmod -R a+rX "$(npm root -g)"

# The tools this Workbench declares, pinned.
# RUN ...

WORKDIR /workspace
```

For another runner, swap the runner line, for example Claude Code:

```dockerfile
ARG CLAUDE_CODE_VERSION=<pinned version>

# The runner.
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    && chmod -R a+rX "$(npm root -g)"
```

An OpenCode Workbench that runs on a Claude subscription uses OpenCode 2's Claude Agent provider, so it is experimental with OpenCode 2: install OpenCode 2.2.3 or newer and Claude Code too, both pinned. The image holds no credential. Native sign-in runs inside local or Docker, where Claude Code owns the login; on a worker it stays in the starting member's folder. The reference CLI uses model keys only on E2B and Daytona. Native sign-in there is a feature of the optional workbenches.dev service.

```dockerfile
ARG OPENCODE_VERSION=<pinned 2.2.3 or newer>
ARG CLAUDE_CODE_VERSION=<pinned version>

# The runner, OpenCode 2, and Claude Code, which its Claude Agent provider runs.
RUN npm install -g @opencode/cli@${OPENCODE_VERSION} @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    && chmod -R a+rX "$(npm root -g)"
```

Start from a base that already carries heavy dependencies when the work needs them (a browser automation image for UI work, a language toolchain image), and add the runner and tools on top.

## Building and publishing images

- `image: {build: ./Dockerfile}` lets `docker` consumers build from the package. `wb build <alias>` builds and caches it ahead of time.
- The reference engine needs a published image for `daytona`. A `daytona` Dockerfile is built by workbenches.dev when the version is pushed, and that image serves workbenches.dev cloud runs only; `wb run` on `daytona` still refuses it. On `e2b` it can build from the package's Dockerfile, but a published image avoids a template build on each new tag, and `docker` consumers benefit from one instead of building locally. Declare the image, store the version with `wb push`, then upload with `wb image push <local-image> <org/name@version>`. The tag replaces every version character outside `[A-Za-z0-9._-]` with `_` and accepts an image once. A version may reuse an earlier version's tag only in the same Workbench's registry repository. See the wb-publishing skill.
- Smoke every declared runtime. Smoke on `e2b` and `daytona` creates a billable sandbox.

## Workspaces and git

- A git worktree does not work in `docker`: its `.git` file points at the parent repository, which is not mounted. Tell users to give containerized runs a full clone.
- If the work commits, say in the instructions to commit at every working step, so a crash costs minutes, not hours.
