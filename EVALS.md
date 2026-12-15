# Workbench evaluations

An eval answers whether a Workbench does its job, and whether a change made it better. It gives the same real requests to several setups, such as this version, the last one and a plain model, then checks the finished work with yes or no questions.

This guide describes `spec: 2`, which `wb eval init` creates. Evals written with `spec: 1` keep working and are described in [Spec 1 evals](#spec-1-evals).

## Start here

```sh
wb eval init .#my-workbench          # creates evals/ with one example case
wb validate .#my-workbench           # checks the files
wb save ./.workbenches/my-workbench
wb eval my-workbench --dry-run       # shows the plan, starts nothing
wb eval my-workbench --calibrate     # proves the cases, without paying for agents
wb eval my-workbench --max-cost 10   # runs it
```

Everything lives in the package's `evals/` folder:

```text
evals/
  eval.yml                  what to compare, and how
  cases/<case>/case.yml     one request and its checks, next to the check's own files
  fixtures/<name>/          starting folders
  shared/                   files every case's checks can use
  variants/                 other instructions, skills and runner configuration to try
  candidates/<name>/        whole Workbenches to choose from
```

The agent never sees this folder. Case names, fixtures and setups are lowercase words joined by hyphens. Links and special files are refused.

## What to compare

`eval.yml` can be this short. It compares this version with the last release:

```yaml
spec: 2
judge: { model: openai/gpt-6.2-sol }
```

Name the setups to compare something else:

```yaml
spec: 2
setups:
  current: { workbench: self }
  last: { workbench: self@0.1.2 }
  short-prompt: { workbench: self, instructions: variants/short.md }
  cheaper: { workbench: self, model: openai/gpt-5.6-terra }
  plain: { runner: opencode, model: openai/gpt-6.2-sol }
baseline: last
trials: 3
parallel: 2
max_cost: 20
judge: { model: openai/gpt-6.2-sol }
```

| Key | Use |
| --- | --- |
| `setups` | The setups to compare. Without it, this version runs against the last different release, or against its own model without the Workbench when there is none |
| `baseline` | The setup the others are compared with, check by check. Without it, the result still names a winner |
| `trials` | Attempts per case and setup. Default 3 |
| `parallel` | Attempts at the same time. Default 1 |
| `max_cost` | Stops starting new work at this many dollars, for agents and judge together. Optional |
| `judge` | `{ model, runner, image }`. The model is required when a check uses `judge` |

### A Workbench setup

`workbench` is `self`, `self@0.1.2`, `org/name`, `org/name@1.0.0`, or `./candidates/<name>`. Any of these can be swapped, and everything else stays the same:

| Key | Swaps |
| --- | --- |
| `model` | The model. The Workbench's own provider routes still apply |
| `instructions` | The instructions file, a Markdown file |
| `skills` | The complete list of skills. A name keeps one of the package's skills, a path adds a folder. An empty list removes them all |
| `runner_config` | The runner's configuration file or folder, for example for another reasoning level |

Paths are relative to `evals/` and must be in `variants/` or `candidates/`, because the agent sees what is swapped in. To try another runner or image, copy the package into `candidates/`. Change one thing per setup to learn why something won.

`self` is the package as it was when the eval started. A reference without a version uses the latest release you can access, and the result records which one it was.

### A plain setup

`runner` and `model` without `workbench` run a model on its own, with no instructions, skills, tools or servers. It keeps the Workbench's permissions and machine size on the same runner. Give it a `runner_config` of its own, or an `image` from the platform's base images, when the comparison needs one. In Docker, a plain setup on another runner may use every tool.

`team` is reserved for setups in which one agent hands work to others. `wb eval` refuses it for now.

## Cases

A case is one request, the files it starts from, and what has to be true at the end:

```yaml
prompt: Add a speaker filter to the transcript page.
workspace: { repository: example/app, commit: "21832921" }
timeout: 45m
solution: { commit: "e8b0d059" }
mistake: { patch: first-try.patch }
checks:
  - id: tests
    run: bun test
  - id: keeps-turns
    judge: Filter to someone who spoke twice. Both turns show, each with its own time.
  - id: tab-title
    judge: The browser tab names the open page.
    optional: true
```

| Key | Use |
| --- | --- |
| `prompt` | What a person would type |
| `workspace` | `{ fixture: name }` or `{ repository: owner/name, commit: "sha" }`. Without it, an empty folder |
| `checks` | Yes or no questions. At least one is required to pass |
| `timeout` | The agent's time, such as `45m` or `2h`. Default `30m` |
| `solution` | Finished work that must pass: `{ commit: "sha" }`, or `{ patch: file }` from the case's folder |
| `mistake` | Finished work that must fail, such as a first attempt that had to be corrected |
| `steps` | Several requests in a row instead of one: a list of `prompt`, `checks` and optional `timeout` |

Quote commits. YAML reads some of them as numbers, and those are refused.

**Repositories.** The agent gets exactly the files of that commit, in a new Git repository with one commit, no remote and no history. The files are fetched with your GitHub access, which the agent doesn't get. A setup that requires `GITHUB_TOKEN` or `GH_TOKEN` can't run a repository case. Submodules, Git LFS and links that leave the repository are refused, and so are more than 500 MiB of files.

**Steps.** Each step is a new session that continues with the files of the one before, as a person does on another day. Every step is graded on its own.

### Checks

Every check has `run` or `judge`. `optional: true` counts in the score and can't fail the attempt.

**`run` is a command** in a copy of the finished work. Exit 0 is yes, and other exits are no. Use it for facts: it builds, the API returns the change, the file has the right rows.

**`judge` is a sentence that is true or false.** Another model opens the finished work, runs it, uses it as a person would, and answers with its evidence. Use it for what a person would see or read. Say exactly what to do and what must or must not happen. "Typing doesn't delete it" leaves room for a click, "Select the whole block, then type. Nothing in it changes" doesn't.

Both can use these, which are outside the finished work:

| Variable | Holds |
| --- | --- |
| `$CASE` | The other files of the case's folder, without `case.yml`, `solution` and `mistake` |
| `$SHARED` | `evals/shared/` |
| `$REPLY` | A file with the agent's last reply |
| `$OUTPUT` | The files the agent returned as its outcome |

A script can answer several checks itself. Leave out `id`, and write JSON to `$RESULT`:

```json
{ "checks": [{ "id": "builds", "pass": true, "note": "Built in 4 s", "optional": false }] }
```

Scripts run in the evaluated Workbench's environment, whichever setup did the work. Install and build in the workspace or in `$TMPDIR`, because programs can't run from `/tmp` in Docker. A command that can't be found, runs out of time, is killed or writes an invalid `$RESULT` is a grading problem, not a no, and leaves the attempt ungraded. `timeout` applies to each command.

### The judge

The judge has one session of up to 30 minutes per step, on its own copy of the files from before the scripts ran. It sees the request, the files and the changes. It never sees which setup did the work, what it cost, or what the scripts answered.

It runs in the Workbench's environment unless `judge.image` names another image. That image needs the runner, whatever the app needs, and a browser when checks need one. In Docker it may do anything inside its container. On your own machine its permission requests are refused.

What it can't answer is asked once more in a new session. If that stays open, the attempt is ungraded and counts for nobody.

### Prove the cases

Before any agent starts, every case's scripts run on files with known answers. The starting files and `mistake` must fail a required check, and `solution` must pass all of them. Otherwise the eval stops, because the check is wrong. What only the judge can settle is marked and left for `--calibrate`. With steps, only the first one is tested, on its starting files.

`--calibrate` does the same with the judge, and starts no agents. Run it a few times on a new judge check. An answer that changes between runs means the sentence is unclear.

## Run it

`wb eval` runs on your machine, locally or in Docker. The plan shows the cases, setups, models, sessions and the cost cap, and asks before anything starts. Outside a terminal, `--yes` confirms it.

| Option | Use |
| --- | --- |
| `--case <name>`, `--setup <name>` | Only these. Repeat them for more. The baseline is always included |
| `--trials <n>`, `--parallel <n>`, `--max-cost <usd>` | Override `eval.yml` |
| `--runtime local\|docker` | Where to run. Default: the first one the Workbench declares that works here |
| `--env NAME=value`, `--env-file <path>` | Values for variables the packages declare |
| `--dry-run` | Only the plan |
| `--calibrate` | Only prove the cases, judge included |
| `--json` | One result document on stdout, everything else on stderr |

All setups are checked first: the package, the model route, the key, the image and the variables. Problems are reported together, before anything is spent. A prompt that also appears in a setup's instructions, skills or configuration is refused, because that setup knew the question.

Setups take turns, so a slow hour affects all of them. Permission requests and questions are refused. An agent that runs out of time is graded on what it left. An attempt that breaks before its agent did anything is tried once more, and three equal failures in a row stop that setup.

At the cap, or when a call's price is unknown and there is a cap, no new attempt starts. Attempts that already started are finished and graded, so the total can end above the cap. Work on a subscription costs $0 and shows an estimate at API prices.

Ctrl-C stops the agents, removes their containers and folders, and keeps the finished attempts. The exit code is 0 after a measurement, whatever it found, 1 when an attempt stayed broken or the eval was refused, and 130 after a cancel.

Local runs share your machine. Temporary copies keep the work apart, but they aren't a security boundary. Use Docker for packages you don't know.

## Read the result

The report starts with the winner. Correctness decides first: the setup that passed the most attempts, then the higher score. When setups tie on both, the lower cost per pass wins. Prices within 10% of the cheapest count as the same, and then the faster setup wins. A win is marked early until enough cases show it is unlikely to be luck. That takes at least six cases for two setups, and more when you compare more.

Nothing wins when nothing passed, when the setups weren't all graded on the same cases, or when the most correct setups tie and a price is unknown.

- **Passed** counts attempts where every required check got a yes.
- **Score** is the average share of yes answers, first per case and then over the cases. Optional checks count.
- **Cost per pass** is what a setup's agents spent, failed attempts included, divided by its passes. The judge's cost is left out, because the setup didn't cause it. Work on a subscription counts at API prices.
- **Now failing** and **Fixed** list the checks that got worse or better than the baseline, with a reason.
- **Broken**, **Ungraded** and **Not run** attempts are listed apart. They count in the cost and never in a score.

A setup is called better or worse than the baseline only when the difference in score is unlikely to be luck. Until then, use the list of changed checks, not the score.

Read every failure before you trust a number, and look at some passes. When a Workbench changes, run the whole eval again.

```sh
wb eval show                          # the newest result
wb eval show <id> --failures          # what didn't pass, and why
wb eval show <id> --case x --setup y  # every answer with its evidence
wb eval open <id> --case x --setup y  # the finished files, to run yourself
wb eval rm <id>                       # removes the result and its files
wb eval rm --older-than 30d
```

### Keeping finished work

Every attempt's finished files, outcome, reply, transcript and full tool output are kept in the Workbench home until `wb eval rm`, readable only by you. The files are a `.tar.gz` with `work/` and `output/`, which `open` restores as `workspace/` and `output/`.

`node_modules`, `__pycache__` and Python virtual environments are left out and listed. Checks still see them. Links that point outside the workspace are left out for checks too, except a virtual environment's link to its Python. Finished work above 1 GiB compressed isn't kept, and the attempt is still graded. A judge's screenshots are kept up to 20 files and 20 MiB per step.

## Run on workbenches.dev

`--cloud` runs a pushed Workbench on workbenches.dev, with your organization's keys and sandbox hours:

```sh
wb eval example/expert@1.0.0 --cloud --max-cost 20
wb eval show --cloud                  # the newest 20, with their IDs
wb eval show <id>
wb eval open <id> --case example --setup next
wb eval cancel <id>
wb eval rm <id>
```

It takes `--case`, `--setup`, `--trials`, `--parallel`, `--max-cost`, `--worker`, `--dry-run`, `--yes` and `--json`. Push a local package with `wb push` first. Without a version it uses the latest release.

With `--worker <name>`, every session runs on one of your organization's own machines instead, without sandbox hours. The worker must be online, run `wb` 1.13.0 or later, and have one runtime, Docker or local, that fits every setup. Agents use your own sign-in on that machine when there is one, and the judge uses the organization's key.

The eval doesn't need your terminal. After Ctrl-C or a lost connection it goes on, and `show` finds it again. `show`, `open`, `cancel` and `rm` recognize a cloud eval by its `wbe_` id. Results and files stay on workbenches.dev until someone in the organization removes them with `rm`.

## The result document

`--json`, and `result.json` in the Workbench home, follow the [result schema](schemas/eval/v2/result.schema.json). The schemas for `eval.yml` and `case.yml` are [next to it](schemas/eval/v2/).

It records what is needed to check or repeat the eval: the Workbench and engine versions, every setup's package digest, runner, model, route and image, every case's digest and starting commit, the options, every attempt with its answers, evidence, cost, tokens and time, and the summary. Unknown costs are `null`, never 0. `known` next to a `null` total holds the part that is known. `summary.winner` names the winning setup, or `null`, with the reason and whether it is early. Its test covers whatever beat each other setup, and counts every pair of setups. Comparisons with the baseline use a paired permutation test over cases, with Holm's correction for several setups, at 0.05.

Host folders, values of declared variables and values that look like credentials are hidden. Transcripts, replies and files are named by keys and kept apart.

## Spec 1 evals

`spec: 1` is frozen: evals that use it behave as before, and new features go to `spec: 2`. It measures one Workbench against plain models.

### Configuration

An optional `evals/` directory contains `eval.yml`, `train/<case>/`, `holdout/<case>/`, optional shared `fixtures/<name>/`, and optional hidden `check-files/`. When `evals/` exists, `eval.yml` is required. Only `spec` is required:

```yaml
spec: 1
run:
  trials: 3
  parallel: 2
  max_cost: 5
  runtime: docker
  split: all
compare:
  models:
    - deepseek/deepseek-v4-pro
    - qwen/qwen3.8
  image: images.workbenches.dev/base/opencode-bun:1.0.0
judge:
  model: deepseek/deepseek-v4-pro
```

`spec` must be the integer 1. Unknown fields at every level are errors. Defaults are three trials per case and arm, parallelism 1, no cost cap, split `all`, and the first declared local or Docker runtime. Trials and parallelism are positive integers; max cost is finite nonnegative USD. `runtime` must be declared by the manifest and must be `local` or `docker`. E2B and Daytona are refused before preparation or model calls. CLI values override `eval.yml`, which overrides engine defaults.

Omitting `compare` runs one plain arm on the Workbench model. `compare: false` runs only the Workbench arm. An omitted `compare.models` also means the Workbench model. A supplied list must be nonempty, unique canonical `provider/model` ids. Each model gets its own plain arm, route preflight, and native connection isolation. No runner or model substitution is permitted. `judge.model` is required if any case has a rubric.

`compare.image` selects a versioned platform base image, such as `images.workbenches.dev/base/pi-bun:1.0.0` or a reference with `@sha256:<64 hex digits>`. The image name must equal the runner or start with its name plus a hyphen. Custom registries, unversioned tags, mismatched runners, and image overrides on local are errors (`EVAL_PLAIN_IMAGE_UNSUPPORTED`). Without an override, Docker uses `images.workbenches.dev/base/<runner>:1.0.0`.

### Cases

Case names match `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$` and are unique across train and holdout. Either split may be absent. Reserve holdout for the final measurement. Each case requires `prompt.md` and an executable regular `check` file. Optional files are `case.yml`, `fixture/`, `reference/`, `judge.md`, and `check-files/`. Metadata and author fixtures must be regular files and directories, never symlinks or special files.

```yaml
fixture: empty-project
timeout_minutes: 10
compare:
  image: images.workbenches.dev/base/pi-bun:1.0.0
```

`fixture` selects a shared starting workspace under `evals/fixtures/`. It conflicts with a case-local `fixture/`; without either, the workspace starts empty. `reference/` is a complete known-good finished workspace, required only for calibration. `timeout_minutes` is finite and positive, defaults to 10, and applies separately to the agent and check. Case `compare.image` overrides the evaluation image for that case and accepts only `image`.

Shared and case `check-files/` trees merge next to the check after the agent stops. File collisions, symlinks and special files are refused. The check locates support files relative to its own path. Checks, references, rubrics, and other cases are never staged into the agent package. Leak lint refuses an entire prompt sentence of at least eight words or a holdout case name outside `evals/`; it is a deterministic contamination check, not proof against training-data contamination.

### Grading

After the native session stops, the finished workspace is handed off to a fresh grading workspace and runtime using the Workbench image, including for plain agents. Checks run there, never on the host for a non-local runtime. Agent-installed system tools do not enter grading. The handoff includes ignored files and dependencies, excludes agent Git metadata, and preserves relative symlinks whose targets stay in the workspace. Absolute and escaping links are left out. Special files or transfer failures are check infrastructure failures. Fixtures and references remain limited to regular files and directories.

The check and support files are staged under the grading workspace's `.git/` area using the runtime file binding, outside workspace content. The working directory is the grading workspace. The check receives `WORKBENCH_EVAL_RESULT`, the absolute path for an optional JSON result:

```json
{"verdicts":[{"id":"builds","score":1,"weight":1,"required":true,"note":"Build passed"},{"id":"coverage","score":0.75,"weight":2,"required":false}]}
```

Verdicts require unique nonempty ids and finite scores in `[0,1]`. Weight is positive and defaults to 1; required defaults to true. Notes are optional and at most 500 Unicode characters. Unknown fields, duplicate ids, or an empty array are invalid. At least one script verdict must be required. With no result file, exit 0 means a required `check` verdict of 1; another exit means 0. An empty or malformed file, a result with nonzero exit, timeout, or workspace failure is infrastructure failure.

`passed` is true exactly when every required script verdict scores 1. `score` is the weighted mean of all script and judge verdicts. Optional verdicts cannot turn required failure into a pass. Infrastructure failures have null passed and score values and are excluded from rate and score denominators; incurred cost is retained.

#### Rubric judging

Optional `judge.md` contains YAML frontmatter and a nonempty rubric body:

```markdown
---
criteria:
  - id: clarity
    weight: 2
    description: The explanation connects the change to an observable benefit.
---
Reward concrete explanations. Penalize unexplained claims.
```

Criteria have unique nonempty ids, positive weights, and nonempty descriptions. The judge receives the prompt, rubric, criteria, final response, and a diff against the immutable starting fixture captured before checking. Agent commits and check writes cannot change that baseline. The diff includes new, removed, and ignored files, capped at 200,000 Unicode characters with an explicit truncation notice. A cut diff records `judge_diff_truncated: true`, even if grading later fails.

The judge returns one `{id, score, reason}` per criterion in `verdicts`; score is in `[0,1]` and reason is nonempty with at most 500 Unicode characters. Missing, extra, duplicate, refused, truncated, or invalid answers are retried once, then become infrastructure failure. Validated criteria become non-required verdicts; they affect score, never pass rate. Judge cost and tokens remain separate, including failed calls. The engine uses native output limits and length recovery, never invented runner flags.

### CLI and execution

These execution examples use an existing spec 1 eval package.

```sh
wb eval example --yes
wb eval example --case add-greeting --trials 2 --no-compare --yes
wb eval example --vs deepseek/deepseek-v4-pro --vs qwen/qwen3.8 --parallel 2 --max-cost 5 --yes
wb eval example --split holdout --runtime docker --json --yes
wb eval example --calibrate --yes
```

Flags: repeatable `--case`, `--trials`, `--parallel`, `--max-cost`, `--runtime`, `--split train|holdout|all`, repeatable `--vs provider/model`, `--no-compare`, `--env-file`, repeatable `--env NAME=value`, `--calibrate`, `--json`, and `--yes`. `--vs` replaces the configured model list, including `compare: false`; combining it with `--no-compare` is an error. The Workbench arm always runs. Consent, environment bindings, output mode, calibration, and case selection are CLI-only.

The pre-run plan shows split counts, trials, all arms, runtime, routes, judge, total agent runs, and cost cap before consent. Every comparison route is resolved and preflighted through the normal runner/runtime connection resolver before any model turn. Unrunnable or uncovered models fail with the model, runner, and runtime named. Unknown models require explicit native route ids and separable packaged connection configuration. The engine never substitutes a connection silently.

`--yes` confirms the plan and is required non-interactively. `--json` writes one final JSON document to stdout and the plan to stderr, without colors. Environment overrides take precedence over file bindings and inherited environment. They apply to agent and judge routes, never checks or reports. Values are not stored in results.

Jobs interleave Workbench and each plain model per case and trial to preserve pairing as far as possible under a cost cap. Once recorded agent plus judge cost reaches the cap, no new jobs start. Running jobs may overshoot. Zero cap starts no jobs. Capped measurements are labeled partial. A runner/runtime failure before work is recorded and retried once in the same slot. Failed work, checks, and judge failures are not retried as new trials.

With `--max-cost`, an unread charge stops further paid work because the cap can no longer be kept: no further attempts, infrastructure retries, judge calls or judge retries start. Already running calls finish. Calibration likewise starts no further rubric calls. Results add optional `stopped_cost_unknown: true`, and the report names the unknown-cost stop separately from `cap_reached`. Without a cap, unknown cost does not stop work. A subscription's null cost is not unknown spending and does not trigger this stop.

Every trial uses a fresh workspace with identical prompt and starting files. Fixture history is discarded; the engine commits one baseline with the fixed identity `Workbench <eval@workbench.invalid>`, clearing inherited author/committer overrides without changing personal Git configuration. Frozen package bytes and eval bytes have independent content digests.

Plain uses the same runner and runtime, but its selected model and connection, and strips instructions, skills, tools, MCPs, and native expertise configuration. Only the selected model's own static connection/model definitions and permission rules remain. OpenCode retains top-level `permission`; Claude Code retains `permissions.allow` and `permissions.deny`, stripping turn limits. Unsupported or inseparable configuration fails the plan. Pi has no permission rules. Machine requirements carry over; the Workbench image, toolchains, and Docker engine settings do not. Each distinct plain image is resolved and pinned once before trials.

Evals reject permission requests and questions. Only permission requests contribute to rejection counts, with action names but no arguments, commands, or paths. Grant unattended permissions in native configuration. Local comparisons are expertise-only because every arm shares the machine. Local OpenCode 1 global configuration applies to all arms and judge and produces a notice when detected by directory entry names; OpenCode 2 and Docker do not. Image/configuration details stay in JSON, not the terminal report.

#### Calibration and exit codes

Calibration starts no agent model turns. Every selected case requires a reference: its script must pass, the untouched fixture must fail, and a rubric reference must score at least 0.8. Judge calls and cap are explicit in the plan. A cap-blocked rubric case fails calibration. Passing script references alone do not establish rubric calibration.

Measurement exits 0 when every started case/arm/model/trial slot has a graded result or no infrastructure failure. A graded retry recovers the same slot even when its grade fails. Unrecovered infrastructure, planning, or execution failure exits 1. Failed work and capped partial measurements otherwise exit 0. Calibration exits 0 only when all selected cases pass calibration. Declining consent exits 1, missing authentication/runtime credentials can exit 3, and SIGINT exits 130. Exit codes describe command completion, not statistical confidence.

### Results and statistics

`evals/<eval_id>/result.json` lives under the Workbench data directory. Measurement records `id`, `pin`, `plan`, `cap_reached`, `trials`, and `summary`; calibration records `calibration` instead of trials and summary. The terminal ends with the report path, without a trailing pin block.

Trial transcripts live beside `result.json` under `transcripts/<case>/<arm>-<trial>.txt`. The arm filename is `workbench` or `plain-<model>`, with `/` in the canonical model id written as `__` and any other character outside `[A-Za-z0-9._-]` as `-` (for example `plain-openai__gpt-5.6-terra-1.txt`). Infrastructure retry attempts add `-retry-1` before `.txt`; they never overwrite the first attempt. Each file renders the trial's normalized Workbench events through the existing human run renderer without color, including recovery turns and events emitted while the session closes. Judge calls are excluded. Transcripts contain only normalized event data, never additional environment or credential data. No file or field is created when no events were captured.

The pin records `spec: 1`, package and eval digests, engine/runner versions, canonical Workbench model, route and native ids, authentication method, runtime and immutable image, billing, start time, each plain model's route/native ids/config retention, distinct plain images, and the judge route. It contains no credentials. Subscription usage is labeled and its cost is null, since a subscription bills nothing per call that the runner can report. Calibration's unused agent route is `not-used` with billing `none`. Do not merge results with different package, case, runner, route, image, or format identities.

Each trial records case, split, `arm` (`workbench` or `plain`), canonical `model`, one-based `trial`, `passed`, score, verdicts/notes, agent/judge costs, tokens, wall time, and final-response character count. Optional `transcript` is the transcript path relative to the result directory, for example `transcripts/example/workbench-1.txt`. Other optional metadata includes plain image identity, permission rejections/actions, diff truncation, and infrastructure code/phase/safe message. Full final responses and native payloads are not part of result.json.

Token counts follow the OpenTelemetry GenAI conventions: `input` counts every prompt token, including those read from or written to a provider cache, and `cache_read` and `cache_write` are those parts of it. `reasoning` is what the runner reported separately; OpenCode leaves it out of `output`, and Claude Code counts thinking within `output` without a separate figure. `judge_input` and `judge_output` count the judge alone. Costs are the runner's own estimates in USD, not provider bills. A cost is null when the runner reported none, as on a subscription; a reported zero stays zero.

An attempt or judge call containing any `usage.updated` with `cost_unknown: true` has null cost even when other turns reported a cost. Trials, calibration rows, and per-arm and per-case statistics add optional `cost_unknown: true` to distinguish unread spending from subscription billing. Existing numeric summary costs retain their meaning as sums of recorded costs, and are lower bounds when this marker is present.

`summary.arms.workbench` and each entry of `summary.arms.plain` contain passed count, graded count `n`, 95% Wilson `pass_interval`, mean score, total and agent/judge costs, `unpriced_trials`, `cost_per_pass`, median time and tokens, infrastructure count, and verdict means. Plain entries include `model`. Costs sum what was reported, and `unpriced_trials` counts trials with a null cost. With no passes or any unpriced trial, cost/pass is null; with no graded trials means/medians are null and the interval is `[0,1]`. Case rows contain the same per-arm statistics.

For each plain model, pair cases with at least one graded trial on both sides. Each case contributes `d_i = Workbench case pass rate - plain case pass rate`; `difference` is their equally weighted mean. The two-sided paired permutation p-value is the fraction of sign assignments whose absolute sum is at least the observed absolute sum, with tolerance `1e-12`. Zero differences can be removed without changing this fraction. Enumerate all sign assignments with at most 20 nonzero differences; otherwise use 100,000 seeded draws and report `(extreme + 1) / (draws + 1)`, counting the observed assignment so a sampled p is never zero. The generator is unsigned 32-bit `state = (1664525 * state + 1013904223) mod 2^32`, seed 1729; values at least `2^31` choose positive signs.

With several comparisons, Holm adjustment sorts raw p-values ascending, multiplies by the remaining comparison count, takes a running maximum, caps at 1, and restores model order. `significant` means adjusted p below 0.05. With `k` differing cases, the smallest attainable two-sided p is `2^(1-k)`. The reported `minimum_differing_cases` is the smallest k such that `2^(1-k) * comparison_count < 0.05`: six for one comparison, seven for two. There is no hand-picked minimum or bootstrap interval.

`summary.comparisons` contains one entry per plain model: model, paired cases, differing cases, difference, raw and adjusted p, significant, method (`exact` or `monte-carlo`), draws, seed for Monte Carlo, and minimum differing cases. No paired cases produces difference 0 and p 1. The terminal reports these comparisons, arm pass rates/intervals, case counts, and failed required verdict ids with fail counts and first nonempty notes for every failing arm. Each Failures row includes the first failing trial's relative transcript path below it in dim text when available. Infrastructure slots are listed separately with code and phase.

### Validation

Schemas: [eval.yml](schemas/eval/v1/eval.schema.json), [case.yml](schemas/eval/v1/case.schema.json), [grade](schemas/eval/v1/grade.schema.json). `wb validate` also checks filesystem requirements, unique case names/ids, references, rubrics, image policy, and cross-file constraints. Unknown versions/configuration, missing or nonexecutable checks, conflicting fixtures/support files, unsafe paths, invalid grades, route failures, and changed image/route pins are errors with `EVAL_*` codes. Unsupported staging never falls back to running a non-local check on the host.

## Embedding

`@pompeii-labs/workbench/evals` exports the host-neutral eval core. It imports neither Node nor Bun. `EvalSet` accepts an `EvalFiles` read-only source (immediate child names, file kinds and modes, and bytes) and a YAML parser. It validates the definition, fixture selection, support bundles, and leak lint. `EvalFormat` exposes metadata validation alone, as used by package validation. Source paths use POSIX separators; the source must not follow symlinks when reporting file kinds.

For spec 2, `EvalV2Files` reads a frozen file map, `EvalV2Packages` freezes and swaps package maps, `EvalV2Resolution` resolves references through an injected `EvalV2Registry`, and `EvalV2Plain` applies runner-declared configuration isolation. `EvalV2Planner` selects cases and setups and asks an injected `EvalV2PlanningHost` to check packages, routes and images and compute digests. Its returned setups carry frozen package maps and credential-free provenance records. The local implementation under `src/evals/v2/` owns registry access, temporary materialization and normal smoke preflight.

`EvalV2Starting` describes empty and fixture trees through `EvalFiles` and resolves repository trees through injected `EvalV2Commits`, which returns a full commit id and portable file bytes without assuming Git, disk or network. Pass it to `EvalV2Planner` to resolve selected starting and answer commits before preflight. The local repository reader uses one `git cat-file --batch` process per resolved tree, verifying every blob size. `EvalV2Order.at(index)` lazily exposes case/setup/trial slots and counts attempt and step-session totals. `EvalV2Scripts` decides answers through injected `EvalV2ScriptExecution`; `EvalV2Proof` decides case validity through injected `EvalV2ProofHost`. The local `EvalV2Attempt` consumes a resolved setup and starting tree, invokes its optional callback after archiving each step, and returns step metadata and totals. Copying or grading an owned finished folder must happen inside that callback; archive records remain valid after temporary cleanup.

`EvalV2Suite` owns order, parallelism, retry, repeated prework failures and the shared budget. Inject `EvalV2AttemptHost`, `EvalV2SuiteStore` and a UTC clock to run it in memory or another host. The host reports each agent and judge `EvalV2Charge` as soon as it is known, and returns an attempt with a before-work marker. The store receives a checkpoint after every attempt and the final completed, failed or cancelled status. No disk, Node or Bun dependency enters the core.

`EvalPlan` resolves overrides, selects cases, exposes the lazy interleaved `jobs()` order and `jobCount`, and builds the recorded plan. Its `pin` contains the format and model identity; `EvalHostPin` describes the remaining fields the host must capture from its package, engine, runtime, and authenticated routes. `EvalSuite` schedules an injected trial host with the same cost cap and retry policy as the CLI.

`EvalWorkspace.describe` validates and returns starting files, empty directories, commit message, and fixed Git identity. The host materializes that tree and captures an immutable baseline before running an attempt. `EvalGrader` stages an in-memory check bundle and executes through `EvalGradingRuntime`, including the check timeout and reading the optional result file. Runtime implementations own cancellation and bundle release, including the result file under the grading workspace's `.git/` directory. The CLI transports that file through command output and exposes its captured bytes to the core's read operation. `EvalDiff` executes Git inside the grading runtime against the host's staged baseline, not against local host Git. `EvalAssessment` captures and bounds that diff before checking, then combines script and judge verdicts. These operations do not require the attempt to have run on the grading host.

`EvalJudge` accepts a host-owned model connection, supplies the schema and bounded material, validates replies, and retries an invalid or incomplete reply once. `judgePrompt` builds the CLI's judge prompt for hosts that run the native model session themselves. `preparePlain` and `prepareJudge` deterministically derive stripped manifests and file maps from package bytes and the selected model route, without modifying their input. The host supplies its runner's configuration policy through `configuration`, binding it to the supplied in-memory files with `RunnerEvalConfiguration.forFiles`, and supplies the runner's `packagedProviders` declaration. The host serializes the returned manifest and materializes the files. `EvalReport.summarize` produces the same report arithmetic from recorded trials without execution or storage dependencies.

### Grading in a fresh remote sandbox

Daytona's provider exposes `prepareGrading(request, { workspace, baselineDirectory })`. After stopping the attempt's runner, call its prepared runtime's `captureWorkspace('')` to receive bounded tar entries in memory, including ignored files but excluding agent Git metadata. Keep the attempt's original baseline Git directory and frozen package in the provider's asset source, separate from these finished files. Pass their virtual paths in `baselineDirectory` and `request.workbench`; no host filesystem or host Git is required. The provider creates a fresh sandbox from the Workbench's Daytona image, stages the finished workspace, stages the baseline and package read-only, and copies only the original baseline into the grading workspace's writable `.git`. Agent commits are never handed off.

After `await runtime.preflight()`, construct `const adapter = new EvalRuntime(runtime)` from `@pompeii-labs/workbench/evals`. Use `new EvalGrader(files, adapter)` for the check and `() => new EvalDiff(adapter).against(baselineCommit, baselineDirectory)` for the diff passed to `EvalAssessment`. `files` is the frozen eval source, and `baselineCommit` is the original starting commit. The adapter handles command output, cancellation, timeout classification, and result bytes; Daytona stages each check bundle directly from memory. Each bundle release is idempotent. Always call `runtime.cleanup()` in `finally`, including when preflight or assessment fails, to release outstanding bundles and delete the grading sandbox. This embedding API does not change CLI runtime selection: `wb eval` still runs locally or in Docker. E2B does not stage grading bundles.
