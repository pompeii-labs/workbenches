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
| `wb run <ALIAS> [PROMPT]` | Requires a task through the positional prompt, `--task`, `--task-file`, or `--stdin`. `--final`, `--json`, or `--detach` choose the output. `--dir` sets the workspace; `--repo owner/name [--ref]` works on an isolated GitHub checkout; `--workspace NAME=PATH` binds named workspaces; `--env-file`, `--env NAME=value`, `--connection`, `--runtime`, `--allow-host-docker`, `--allow-unchecked-gpu` (only after the person confirms the host has the GPU discovery missed). Unknown options are rejected. |
| `wb ps [--all] [--json]` | Active and resumable sessions, with `needs_input` and pending requests. |
| `wb status [--line\|--json]` | Live progress of every active run on the machine and runs that ended in the last 10 minutes: plan bar from the agent's todo list, current todo, elapsed time, cost, and pending input first. `--line` prints one line for a status bar such as Claude Code's `statusLine`. |
| `wb wait <SESSION\|RUN> [--run] [--after SEQ] [--timeout SECONDS] [--json]` | Read-only. Returns at the next turn boundary, terminal state, or input request. |
| `wb send <SESSION> [TEXT\|--task-file F\|--stdin] [--steer\|--queue] [--json]` | Send to an idle session, steer the active turn, or queue a follow-up. Uses the inherited environment for credentials. |
| `wb resume <SESSION> [PROMPT\|--task T\|--task-file F\|--stdin] [--detach] [--json\|--final] [--env-file] [--env] [--connection]` | Continue a resumable session with new input. Use `wb send` for agent-driven session control. |
| `wb answer <SESSION> <REQUEST> [RESPONSE\|--response-file F\|--stdin\|--reject] [--json]` | Answer one pending permission or question. |
| `wb attach [SESSION] [--json\|--final]` | Replay and follow the latest run. Read-only. |
| `wb kill <SESSION>` | Cancel the active run. |
| `wb outcome <RUN\|OUTCOME> [--json] [--apply] [--export DIR] [--workspace DIR]` | Inspect a run's durable result, apply pending changes, or export a bundle. `--recover` collects partial work from a failed E2B run's sandbox without new model work; `--discard-recovery` abandons it. |
| `wb clean [--older-than 30d] [--include-sessions] [--apply]` | Preview, then remove old run data. |

## Author

`wb eval init [package]` creates a spec 2 eval configuration and example case in a local source package, with no explicit setups. Run `wb validate` after editing; the generated files validate unchanged. Preview with `wb eval <ALIAS> --dry-run`, prove examples with `--calibrate --yes`, then measure with `--yes`.

`wb eval org/name[@version] --cloud --max-cost 20 --yes` plans and follows an eval on workbenches.dev with the `wb login` organization key. An unversioned reference selects the latest release. A dry-run plan always precedes confirmation; a cap in that plan or `--max-cost` is required to start. `--yes` is required with JSON or without a terminal. Supported overrides are `--case`, `--setup`, `--trials`, `--parallel` and `--max-cost`. Local references must be pushed first. Runtime, environment, calibration, split and comparison overrides are refused. Progress is on stderr, and `--json` prints one final unchanged server eval. Ctrl-C exits 130 and leaves the eval running. Connection failures retry quietly, then report how to come back. Use `wb eval show wbe_...`, `wb eval open wbe_... --case <case> --setup <setup>` and `wb eval cancel wbe_...` without `--cloud`; show never waits. `show --failures` works for local and cloud results. Cloud open uses the shared archive reader and a new or empty folder, without copying cloud history locally. `rm` only removes local results and `cancel` only accepts cloud IDs.

`wb eval <ALIAS> --yes` runs spec 1 or spec 2 evaluations. Spec 2 resolves selected starting and answer commits and frozen setup packages, checks routes, environment and images, prints the plan, proves cases through scripts in self's runtime, then runs and grades attempts to a verdict. Starting files and mistakes must fail a required script check, and solutions must pass all required script checks. Passing starting files or mistakes with a required judge check instead need the judge. Only the first step is proven for stepped cases. Refusals and grading problems are reported together as `EVAL_CASE_REFUSED`. `--calibrate` proves examples with scripts and judges without agents. `--dry-run` prints the plan without consent, proving or sessions on any input. With `--json`, stdout is one plan or result document; progress and location go to stderr. Repeat `--setup NAME` to select spec 2 setups; the baseline remains included. Shared overrides are `--case`, `--trials`, `--parallel`, `--max-cost`, `--runtime local|docker`, `--env` and `--env-file`. Spec 2 refuses spec 1's `--vs`, `--no-compare` and `--split`. Its cap counts agent and judge API charges, excludes subscription estimates, and stops new attempts on unknown spend while started attempts finish grading. Results checkpoint after each ended attempt; Ctrl+C cleans up and saves a cancelled result. Measurement exits 0 for any verdict, 1 for broken execution and 130 for cancellation.

`wb eval show [id]` prints the newest or named report; `--case` and `--setup` show full answers and evidence, and `--json` prints the document. `wb eval open <id> --case <case> --setup <setup> [--trial <n>] [--to <folder>]` restores the last finished step and lists omitted paths without running anything. The target must be new or empty; case or setup may be omitted when unique, and trial defaults to the first. `wb eval rm <id>` or `wb eval rm --older-than 30d` lists sizes, then asks on a terminal or requires `--yes` elsewhere. Spec 1 reports remain inspectable and removable, but lack finished-work archives, full replies and judge evidence. To run an alias named show, open or rm, pass an eval run flag such as `--dry-run`, `--trials` or `--yes` without an id or age.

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

## Connections and settings

| Command | What it does |
| --- | --- |
| `wb connect [WORKBENCH] [--runtime] [--harness] [--provider] [--method] [--stdin\|--remove]` | Save the default provider and sign-in method for a runner and runtime, fill that runtime's credential store, and check it. `--stdin` reads an API key (a terminal gets a hidden prompt instead), `--remove` deletes the provider's entry. Exits 3 when not ready. |
| `wb connect --runtime e2b\|daytona [--stdin\|--status\|--remove]` | Save, check, or remove a sandbox provider key. |
| `wb connect --worker <WORKER> <RUNNER> [--provider] [--method]` | Sign the calling member in to a runner on a workbenches.dev worker, from any machine with `wb login`. Relays the runner's own sign-in, or a hidden API-key prompt, to the worker; needs a person at the terminal. |
| `wb update [--check]` | Update the CLI binary. |

## Workers (workbenches.dev)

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
| `connections.json` | `wb connect` defaults. No secrets. |
| `metadata/models/` | The cached model catalog, refreshed every 6 hours. |

Registry organization keys and runtime keys live in owner-only files in the same directory. Never open them: check them with `wb whoami` and `wb connect --runtime <name> --status`.

## Environment the CLI reads

- Provider keys named in the model catalog (see `connections.md`).
- `E2B_API_KEY`, `DAYTONA_API_KEY`, `DAYTONA_API_URL`.
- `GH_TOKEN`, `GITHUB_TOKEN` for private GitHub sources and `--repo` runs (falls back to `gh auth token`). A `GH_TOKEN` exported as an empty string means no token: the `gh auth token` fallback is skipped.
- `WORKBENCH_HOME`, `NO_COLOR`, `FORCE_COLOR`.
- `DO_NOT_TRACK` disables anonymous save and run counts.
