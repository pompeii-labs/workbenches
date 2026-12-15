# Workbench evaluations

An eval answers whether a Workbench does its job, and whether a change made it better. It gives the same real requests to several setups, such as this version, the last one and a plain model, then checks the finished work with yes or no questions.

This guide describes `spec: 2`, which `wb eval init` creates. `spec: 1` evals were removed in 1.13.0; see [Spec 1 evals](#spec-1-evals).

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

**`run` is a command** in a copy of the finished work. Exit 0 is yes, and ordinary nonzero exits are no. Exit 125 means the check could not grade, for example `bun install || exit 125`, and leaves the attempt ungraded, counting for nobody. This also applies to scripts that write `$RESULT`: exit 125 takes precedence over its contents. Use it for facts: it builds, the API returns the change, the file has the right rows.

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

Scripts run in the evaluated Workbench's environment, whichever setup did the work. Install and build in the workspace or in `$TMPDIR`, because programs can't run from `/tmp` in Docker. A command that can't be found, runs out of time, is killed or writes an invalid `$RESULT` is a grading problem, not a no, and leaves the attempt ungraded. Failure notes show the first error, failure, assertion or stack line, skipping script-exit summaries, or the last non-empty line if none matches. `timeout` applies to each command.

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

`node_modules`, `__pycache__` and Python virtual environments are left out and listed. Checks still see them. Links that point outside the workspace are left out for checks too, except a virtual environment's link to its Python. An absolute link into the workspace, as Bun writes for a `file:` package, is kept and made relative. When a left-out link was inside a `node_modules`, that whole `node_modules` is left out, so the check's setup installs it again instead of getting half of it. Finished work above 1 GiB compressed isn't kept, and the attempt is still graded. A judge's screenshots are kept up to 20 files and 20 MiB per step.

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

It records what is needed to check or repeat the eval: the Workbench and engine versions, every setup's package digest, runner, model, route and image, every case's digest and starting commit, the options, every attempt with its answers, evidence, cost, tokens and time, and the summary. Unknown costs are `null`, never 0. Token counts follow the OpenTelemetry GenAI conventions: `input` includes tokens read from or written to a provider cache, and `cache_read` and `cache_write` are those parts of it. `known` next to a `null` total holds the part that is known. `summary.winner` names the winning setup, or `null`, with the reason and whether it is early. Its test covers whatever beat each other setup, and counts every pair of setups. Comparisons with the baseline use a paired permutation test over cases, with Holm's correction for several setups, at 0.05.

Host folders, values of declared variables and values that look like credentials are hidden. Transcripts, replies and files are named by keys and kept apart.

## Spec 1 evals

`spec: 1` evals were removed in 1.13.0. `wb eval` refuses them and names this guide; a package that still carries one keeps loading and running. Results saved by spec 1 can be removed with `wb eval rm`.

## Embedding

`@pompeii-labs/workbench/evals` exports the host-neutral eval core. It imports neither Node nor Bun. `EvalReader` loads a package's evals from an `EvalFiles` read-only source (immediate child names, file kinds and modes, and bytes) and a YAML parser. Source paths use POSIX separators; the source must not follow symlinks when reporting file kinds.

`EvalFrozenFiles` reads a frozen file map, `EvalPackages` freezes and swaps package maps, `EvalResolution` resolves references through an injected `EvalRegistry`, and `EvalPlain` applies runner-declared configuration isolation. `EvalPlanner` selects cases and setups and asks an injected `EvalPlanningHost` to check packages, routes and images and compute digests. Its returned setups carry frozen package maps and credential-free provenance records. The local implementation under `src/evals/` owns registry access, temporary materialization and normal smoke preflight.

`EvalStarting` describes empty and fixture trees through `EvalFiles` and resolves repository trees through injected `EvalCommits`, which returns a full commit id and portable file bytes without assuming Git, disk or network. Pass it to `EvalPlanner` to resolve selected starting and answer commits before preflight. The local repository reader uses one `git cat-file --batch` process per resolved tree, verifying every blob size. `EvalOrder.at(index)` lazily exposes case/setup/trial slots and counts attempt and step-session totals. `EvalScripts` decides answers through injected `EvalScriptExecution`; `EvalProof` decides case validity through injected `EvalProofHost`. The local `EvalAttempt` consumes a resolved setup and starting tree, invokes its optional callback after archiving each step, and returns step metadata and totals. Copying or grading an owned finished folder must happen inside that callback; archive records remain valid after temporary cleanup.

`EvalSuite` owns order, parallelism, retry, repeated prework failures and the shared budget. Inject `EvalAttemptHost`, `EvalSuiteStore` and a UTC clock to run it in memory or another host. The host reports each agent and judge `EvalCharge` as soon as it is known, and returns an attempt with a before-work marker. The store receives a checkpoint after every attempt and the final completed, failed or cancelled status. No disk, Node or Bun dependency enters the core.

`prepareJudge` deterministically derives a stripped judge manifest and file map from package bytes and the selected model route, without modifying its input. The host supplies its runner's configuration policy through `configuration`, binding it to the supplied in-memory files with `RunnerEvalConfiguration.forFiles`, and supplies the runner's `packagedProviders` declaration. The host serializes the returned manifest and materializes the files.
