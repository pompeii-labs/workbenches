# Command reference

Run `wb <command> --help` for the authoritative flags of your installed version. Bare `wb` prints help. Errors are `error: <message>` on stderr, or a red `✗ <message>` in a terminal.

## Discover and save

| Command | What it does |
| --- | --- |
| `wb list [SOURCE]` | With no source, saved aliases. With a local path, GitHub URL, or `owner/repo`, the packages under its `.workbenches/`. |
| `wb save <SOURCE> [--as ALIAS] [--name PKG] [--ref REF] [-f]` | Save a registry `org/name` (latest release) or `org/name@version` (that exact version, prereleases included, kept by `wb upgrade`), a GitHub URL, or a local path. Remote packages are frozen snapshots; local paths stay live: every new run reads the current files, so edits need no further save. `-f` replaces a saved package that changed. |
| `wb view <WORKBENCH> [--json]` | Resolved configuration, provenance, model routes and readiness, runtimes, requirements. |
| `wb unsave <ALIAS>` | Forget an alias. |
| `wb upgrade [ALIAS]` | Refresh saved remote snapshots from their sources. |

Sources: `.#name` and `/path#name` select one package in a repo, `org/name` is the registry, `https://github.com/o/r` is GitHub (use `--name` when the repo publishes several).

## Verify

| Command | What it does |
| --- | --- |
| `wb validate [SOURCE]` (alias `v`) | Parse the manifest and check package files against the schema. |
| `wb smoke [SOURCE] [--runtime R] [--json]` | Prepare the runtime and check runner, tools, and auth. No model request. Billable sandbox on `e2b` and `daytona`. |
| `wb build <WORKBENCH> [--runtime R] [--json]` | Build or pull and cache the image for `docker` or `e2b`. |
| `wb run <ALIAS> --task "..." --dry-run` | Resolve, preflight, and translate without launching. Needs a task. |

## Run and supervise

| Command | What it does |
| --- | --- |
| `wb run <ALIAS> [PROMPT]` | Requires a task through the positional prompt, `--task`, `--task-file`, or `--stdin`. `--final`, `--json`, or `--detach` choose the output. `--dir` sets the workspace; `--repo owner/name [--ref]` works on an isolated GitHub checkout; `--workspace NAME=PATH` binds named workspaces; `--env-file`, `--env NAME=value`, `--auth native\|PROVIDER`, `--runtime`, `--allow-host-docker`, `--allow-unchecked-gpu` (only after the person confirms the host has the GPU discovery missed). Unknown options are rejected. |
| `wb ps [--all] [--json]` | Active and resumable sessions, with `needs_input` and pending requests. |
| `wb status [--line\|--json]` | Live progress of every active run on the machine and runs that ended in the last 10 minutes: plan bar from the agent's todo list, current todo, elapsed time, cost, and pending input first. `--line` prints one line for a status bar such as Claude Code's `statusLine`. |
| `wb wait <SESSION\|RUN> [--run] [--after SEQ] [--timeout SECONDS] [--json]` | Read-only. Returns at the next turn boundary, terminal state, or input request. |
| `wb send <SESSION> [TEXT\|--task-file F\|--stdin] [--steer\|--queue] [--auth] [--json]` | Send to an idle session, steer the active turn, or queue a follow-up. A closed-session continuation resolves auth again; `--auth` can require native or a provider key for it. |
| `wb resume <SESSION> [PROMPT\|--task T\|--task-file F\|--stdin] [--detach] [--json\|--final] [--env-file] [--env] [--auth]` | Continue a resumable session with new input. Use `wb send` for agent-driven session control. |
| `wb answer <SESSION> <REQUEST> [RESPONSE\|--response-file F\|--stdin\|--reject] [--json]` | Answer one pending permission, question, or authentication request. Authentication accepts `native`, the requested one-time code, or `retry`, never a key or password. |
| `wb attach [SESSION] [--json\|--final]` | Replay and follow the latest run. Read-only. |
| `wb kill <SESSION>` | Cancel the active run. |
| `wb outcome <RUN\|OUTCOME> [--json] [--apply] [--export DIR] [--workspace DIR]` | Inspect a run's durable result, apply pending changes, or export a bundle. `--recover` collects partial work from a failed E2B run's sandbox without new model work; `--discard-recovery` abandons it. |
| `wb clean [--older-than 30d] [--include-sessions] [--apply]` | Preview, then remove old run data. |

## Author

An eval compares setups of a Workbench, such as this version, the last one and a plain model, on real cases from the package's `evals/` folder. It spends money on model calls, so show the plan and agree on the spend first. A cost cap is optional.

| Command | What it does |
| --- | --- |
| `wb eval init .#name` | Create `evals/` with one example case. |
| `wb eval <alias> --dry-run` | Show the plan. Starts nothing. |
| `wb eval <alias> --calibrate --yes` | Prove the cases with their scripts and the judge, without agents. |
| `wb eval <alias> --max-cost <usd> --yes` | Run it here, locally or in Docker, and name the winner. |
| `wb eval org/name[@version] --cloud --max-cost <usd> --yes` | Run a pushed version on workbenches.dev. Ctrl-C stops watching, not the eval. |
| `wb eval show [id] [--failures]` | Print a result. Add `--case` or `--setup` for every answer with its evidence. |
| `wb eval show --cloud` | List the newest evals on workbenches.dev with their IDs. |
| `wb eval open <id> --case <case> --setup <setup> [--to <folder>]` | Restore an attempt's finished files. |
| `wb eval rm <id> --yes` | Remove a result and its files. A cloud eval goes for the whole organization. `--older-than 30d` covers local ones. |
| `wb eval cancel <wbe_id>` | Stop a cloud eval. |

Narrow a run with repeated `--case` and `--setup`, and change it with `--trials`, `--parallel` and `--runtime local|docker`. `--json` prints one document on stdout and needs `--yes`. A finished measurement exits 0 whatever it found, 1 when an attempt stayed broken or the eval was refused.

| Command | What it does |
| --- | --- |
| `wb init <NAME> [--dir] [--runner] [--model] [--runtimes local,docker,e2b,daytona] [--image]` | Scaffold `.workbenches/<NAME>` as spec 1. |

## Registry

| Command | What it does |
| --- | --- |
| `wb login [--org SLUG] [--no-browser]` | Browser sign-in that connects one organization. |
| `wb whoami` | Default organization, user, scopes, key expiry. |
| `wb org list`, `wb org use <SLUG>` | Held organizations; set the default. |
| `wb logout [--org SLUG]` | Revoke and forget a key. |
| `wb push [SOURCE] [--org] [--as NAME]` | Store a new immutable internal version. |
| `wb publish <org/name> [--version <v>] [--org <slug>]` | Submit the newest stored release for public review; `--version` names it exactly and fails if a newer one exists. Push first; publish never uploads. |
| `wb unpublish <org/name>` | Make a public Workbench internal again. |
| `wb withdraw <org/name> [--org <slug>]` | Withdraw this Workbench's open review submission (`pending` or `changes_requested`). Fails when none is open. `--org` must match `org/name`. |
| `wb delete <org/name[@version]> [--yes] [--org <slug>]` | Without `--yes`, describe irreversible deletion and make no HTTP requests. With it, delete the whole Workbench, every version, and its images, or list versions and delete only the named version's id. A version's image is deleted unless a later version uses it. The registry refuses version deletion for unfinished runs, the current public version, or the only version; unfinished runs block whole-Workbench deletion. HTTP 409 messages pass through unchanged. `--org` must match the reference, including for previews. |
| `wb image push <IMAGE> <org/name@version> [--org <slug>] [--client docker]` | Resolve the exact stored version first, then export and push its image once to `images.workbenches.dev/org/name:<version tag>`, reusing blobs and uploading bounded chunks. Push the version with `wb push` first. Tags replace every character outside `[A-Za-z0-9._-]` with `_`. A version may reference its own or an earlier version's tag in the same Workbench repository. Registry refusals pass through unchanged. `--org` must match; the removed image flags fail before any request and show the new form. |
| `wb image login [--org] [--client docker]` | Log a Docker-compatible client into the registry. |

## Authentication and settings

| Command | What it does |
| --- | --- |
| `wb auth key <PROVIDER> [--stdin\|--remove]` | Save or remove a private model-catalog provider key, or the host-only `e2b` or `daytona` provisioning key. A terminal gets a hidden prompt; automation uses explicit stdin. |
| `wb auth status [ALIAS] [--runtime NAME] [--json]` | Report key names and authentication availability without values; with a Workbench, explain selection and the reason. |
| `wb auth signin <RUNNER> [--runtime local\|docker] [--workbench ALIAS]` | Drive the runner's native login ahead of a task. Docker requires a Workbench for its image. |
| `wb update [--check]` | Update the CLI binary. |

## Workers (workbenches.dev, optional)

| Command | What it does |
| --- | --- |
| `wb worker start [--name NAME] [--org SLUG] [--runtimes docker,local] [--slots N]` | Register this machine on first use (needs `wb login`), then install and start the background service. `--runtimes` only narrows what the machine can run; both flags are remembered. |
| `wb worker status [--json]` | Online or offline and since when, organization, busy slots, one line per active run, the engine version and disk use, and how to update when a newer `wb` exists. |
| `wb worker logs [-f]` | The lifecycle log: names, ids, states, short task excerpts, never credentials or task output. |
| `wb worker stop [--now]` | Wait for active runs (`--now` cancels them), then stop the service until the next `start`. |
| `wb worker remove [--now]` | Stop, remove the service, and revoke the worker's key. Safe to rerun when the API was unreachable. |

A worker's state lives in `$WORKBENCH_HOME/worker`: its key (`worker.json`, owner-only), its own engine sessions, and one directory per member under `members/`, which holds that member's runner sign-ins. Never open those files.

## Anonymous counts

The CLI reports anonymous save and run counts only for registry Workbenches published by an organization the person holds no login for. Own-organization packages, local paths, GitHub sources, and private versions are never reported. A one-time notice appears before the first report. The only opt-out is `DO_NOT_TRACK` set to any non-empty value other than `0`; it suppresses every report and the notice.

## Where state lives

`WORKBENCH_HOME`, default `~/.workbench`:

| Path | Contents |
| --- | --- |
| `catalog.json`, `packages/` | Saved aliases and package snapshots. |
| `wb.db`, `files/` | Sessions, runs, and events (one SQLite database), and the runner state, checkouts, and live-run scratch they refer to. |
| `outcomes/`, `blobs/` | Durable results. |
| `auth.secrets.json` | Private provider and provisioning keys, never read or print it. |
| `metadata/models/` | The cached model catalog, refreshed every 6 hours. |

Registry organization keys live in separate owner-only files in the same directory; check the organization with `wb whoami`. Model keys are checked with `wb auth status`. Provisioning keys use the host environment. Never open credential files or print their values.

## Environment the CLI reads

- Provider keys named in the model catalog (see [auth.md](auth.md)).
- `E2B_API_KEY`, `DAYTONA_API_KEY`, `DAYTONA_API_URL`.
- `GH_TOKEN`, `GITHUB_TOKEN` for private GitHub sources and `--repo` runs (falls back to `gh auth token`). A `GH_TOKEN` exported as an empty string means no token: the `gh auth token` fallback is skipped.
- `WORKBENCH_HOME`, `NO_COLOR`, `FORCE_COLOR`.
- `DO_NOT_TRACK` disables anonymous save and run counts.
