# Troubleshooting

Start every diagnosis with `wb view <alias>` and `wb smoke <alias>`. They show what the run will resolve and what is missing, without spending model tokens. Remember that `smoke` on `e2b` and `daytona` creates a billable sandbox.

## The run looks slow but nothing happens

A headless run is almost always waiting on a permission prompt. Check `wb ps --json` for `needs_input` and `pending_requests`, then inspect the request and answer it with `wb answer`. Repeated prompts for the same paths mean the Workbench's runner permissions are missing entries; report that to its author instead of approving everything.

## Setup failures

| Symptom | Cause and fix |
| --- | --- |
| `wb: command not found` after install | The bin directory is not on `PATH`. For this shell run `export PATH="$HOME/.local/bin:$PATH"`; tell the person to add that line (or the printed directory) to their shell profile. |
| `Runner CLI is unavailable: opencode` | Install the runner on the host for `local` (non-root install and `PATH` are in SKILL.md), or use a runtime whose image contains it. |
| `Required CLI tool is unavailable: X` | A tool the Workbench declares is missing on the host or in the image. Install it, or use another declared runtime. |
| `Docker CLI is unavailable on the host` | Install and start Docker, or use another runtime. |
| `Workbench X does not declare runtime: Y` | Pick one of the listed runtimes. |
| `requires a GPU but none was found: <reason>. Pass --allow-unchecked-gpu to run on a GPU discovery cannot see.` | GPU discovery (`nvidia-smi` on Linux, `system_profiler` on macOS) found no GPU, for the reason given. Fix the driver or install `nvidia-smi`; pass the flag only after the person confirms the host has the GPU. |
| `requires a GPU but the Docker daemon has no NVIDIA container runtime` | Install the NVIDIA Container Toolkit and run `nvidia-ctk runtime configure --runtime=docker`, then restart Docker; ask the person first. On macOS use the local runtime instead. |
| `Host Docker engine access requires explicit --allow-host-docker authorization` | Only the person can grant this. Explain that it gives the run administrative access to their Docker daemon. |
| `Use a registry publisher/name, full HTTPS GitHub URL, or an explicit local path.` from `wb save` | A bare name is not a registry reference. Use `publisher/name`, a full HTTPS GitHub URL, or a path. |
| `Registry Workbench does not exist: org/name. Internal workbenches need a key for their organization` | Have the person run `wb login --org <org>`. |
| `Saved Workbench X has changed. Rerun with --force to replace it.` | Rerun `wb save` with `-f` after confirming the change is wanted. |
| `wb run requires a task` | Pass `--task`, `--task-file`, or `--stdin`. |
| `Session wb_... needs new input` | Use `wb send wb_... <task>` or pass `--task`, `--task-file`, or `--stdin` to `resume`. |
| `A run started by an earlier version of Workbench is still active` | An old detached run process still owns its files. Wait for it or stop it; the message names the run file to remove if the process is gone. |
| `A Docker run cannot pass NAME to the container: the Docker CLI reads that name itself` | The Workbench declares a name the Docker client reads (`DOCKER_*`, `BUILDKIT_*`, `BUILDX_*`, `COMPOSE_*`, `XDG_*`, `HOME`, `PATH`, `TMPDIR`). Its author must rename the variable; use another declared runtime meanwhile. |

## Worker failures

| Symptom | Cause and fix |
| --- | --- |
| `Sign in first with wb login` from `wb worker start` | Have the person run `wb login` on that machine. |
| `This machine is already the worker X. Run wb worker remove first.` | Drop `--name`, or remove the worker before registering it under another name. |
| `wb worker is not supported on Windows yet` | Workers run on macOS and Linux only. |
| A run on the worker reports `Runner CLI is unavailable` or `Required CLI tool is unavailable` although the tool is installed | The service keeps the `PATH` of the shell that ran `start`. Put the tool on that `PATH`, then `wb worker stop` and `wb worker start` (ask first: `stop` waits for active runs). |
| `<Runner> X on this worker is older than Y, the oldest release Workbench works with` | Update the runner CLI on the worker. |
| A run reports `needs_auth` | Answer the reported request with `native`, the one-time code when `needs_code` is true, or `retry` after making a key available. The request expires after 30 minutes. On workers keys come from organization secrets, not worker storage. |
| `X does not allow auth Y: <model> is routed through ...` | The run requires a provider the model routes leave out. Drop `--auth` or select an allowed provider. |
| `Workbench X declares reserved variables the engine sets itself: ...` on a worker | Workers refuse Workbenches that declare engine-owned names (`PATH`, `HOME`, `GIT_*`, `DOCKER_*`, `BUN_*`, `NODE_OPTIONS`, GitHub tokens, runner sign-in locations). The author must rename them. |
| The worker refuses a run for its runtime or `requirements` | The machine offers none of the Workbench's declared runtimes, or cannot meet its `os`, `cpu`, `memory_gb`, or `gpu`. Check `wb worker status` and `wb view` for the Workbench. |
| A worker run fails at checkout with `The repository could not be fetched` | Read the reason after the colon. The worker needs `git` on the service's `PATH` (on macOS, the Xcode Command Line Tools or Xcode itself). |

Authentication behavior and commands are in [auth.md](auth.md). `--auth native` never falls back to keys; `--auth <provider>` never falls back to native or another provider. Native sign-in from the reference CLI is local or Docker only; E2B and Daytona take keys. Native sign-in there is a feature of the optional workbenches.dev service.

## Workspace pitfalls

- Docker runs mount the workspace at `/workspace`. A git worktree does not work there: its `.git` file points at the parent repository, which is not mounted, so the run cannot commit or diff. Use a full clone (`git clone --local`) and fetch its branch back.
- Docker containers and the host fight over `node_modules` built for different platforms. Give a containerized run its own clone.
- `e2b` and `daytona` edits stay in an outcome until `wb outcome <id> --apply` writes them to your workspace.

## Cleanup

Runs that start servers can leave processes behind. After a session ends, check for orphaned dev servers before starting more. `wb clean` previews old run data; add `--apply` to delete it.
