# Workbench evaluations

`wb eval <saved-alias>` measures a Workbench against plain models on identical packaged cases. Eval authoring is independent of the Workbench manifest and run event protocol.

## Spec 2 execution

### Run on workbenches.dev

`wb eval org/name[@version] --cloud` plans and runs a pushed version on workbenches.dev using the organization key from `wb login`. A bare reference selects the latest release. The CLI always requests and displays the service's dry-run plan before asking for confirmation. Use `--yes` without a terminal or with `--json`. Starting requires a cap in the plan or `--max-cost <USD>`; `--dry-run` only prints the plan. `--case`, `--setup`, `--trials`, `--parallel` and `--max-cost` are sent to the service. Local paths, aliases and Git references are refused with a `wb push` command. `--runtime`, `--env`, `--env-file`, `--calibrate`, `--split`, `--vs` and comparison switches are refused rather than ignored.

```sh
wb eval example/expert@1.0.0 --cloud --max-cost 20 --yes
wb eval show wbe_abcdefghijklmnopqrstuvwx
wb eval show wbe_abcdefghijklmnopqrstuvwx --failures
wb eval open wbe_abcdefghijklmnopqrstuvwx --case example --setup next
wb eval cancel wbe_abcdefghijklmnopqrstuvwx
```

The CLI is an observer, not an executor or grader. It polls no faster than every three seconds, backs off over longer watches, prints changed attempt counts and cost to stderr, and labels incomplete cost. Temporary connection failures retry quietly, then report the unchanged request error and a `wb eval show <id>` command. Neither a lost connection nor Ctrl-C cancels the eval. Ctrl-C exits 130 and prints `Stopped watching. Evaluation <id> is still running.`, followed by `wb eval show <id>` and `wb eval cancel <id>`. The final report uses the local report renderer and records stopped or incomplete evaluation state without changing the service's verdicts. Measurement exit codes match local spec 2. `--json` prints one final server eval object, including extra server fields, with plan and progress on stderr.

`show`, `open` and `cancel` route `wbe_` IDs to workbenches.dev without a `--cloud` flag. `show` on a running eval prints progress and finished attempts without waiting; omitting the ID stays local. `show --failures` works with local and cloud results and lists required no or unclear answers, plus ungraded, broken and not-run attempts, with reasons and copyable open commands. Spec 1 failures remain readable, but their finished files were not retained. `rm` only removes local results; `cancel` only stops cloud evals.

Cloud `open` selects case and setup as local `open` does, defaults to the first trial, refuses ambiguous attempts, and requires a new or empty destination. It downloads the signed work link privately to a temporary file, then calls the same `EvalV2Archive.unpack` as local `open`. A failed download or unsafe archive leaves no restored files or temporary download. A retried attempt opens its retry's work. Cloud results are not copied into local history and local results are not uploaded; only explicit `open` restores cloud files.

`wb validate` reads `evals/eval.yml` with `spec: 2` without resolving releases or repositories. `wb eval` freezes the package, resolves every selected starting, solution and mistake commit, resolves setups into complete packages, checks them, and prints a plan to stderr before confirmation. It proves the selected cases with scripts, runs the attempts, grades their steps and prints the verdict report. With `--calibrate`, script and judge checks together prove the selected examples without measurement attempts. `wb eval init` scaffolds spec 2. Unknown eval spec numbers require upgrading `wb`.

`wb eval <alias> --dry-run` prints the checked plan and exits without confirmation, case proving or sessions, including on non-interactive input. `--json` prints one plan document on stdout. Normal measurement writes one result document under `evals/<id>/result.json` in the Workbench home. It checkpoints after every ended attempt, so a crash loses only running attempts. Ctrl+C cancels active sessions, cleans up temporary runtimes and folders, saves a `cancelled` document and prints its id. Measurement exits 0 regardless of the verdict, 1 for broken execution, or 130 for cancellation.

Attempts follow `EvalV2Order`, with at most `parallel` active. Each attempt runs all its steps in order, then grades each step with scripts before the judge. A timeout is graded on the files left behind. Only a break before any agent work is retried once in the same slot, recorded as `tries: 2`. Work and grading are never repeated as infrastructure retries. Three consecutive attempts for one setup breaking before work with the same reason stop that setup's remaining slots.

One `EvalV2Budget` counts agent and judge API spend together. At `max_cost`, or after an unknown API charge with a cap, no new attempts start; the remaining slots are `not_run` with the cap reason or the identity of the unknown call. Started attempts finish every grading session, including the judge's fresh second session. Calibration instead checks the budget before each new judge session and retry. Subscription charges have `billing: subscription`, cost 0 and a separate runner estimate, which never consumes the cap.

Spec 2 requires `eval.yml` and at least one `cases/<name>/case.yml`. Case and setup names are lowercase with hyphens. Shared starting folders live in `fixtures/<name>/`, hidden check files in the case folder or `shared/`, alternative instructions, skills and runner configuration in `variants/`, and whole alternative packages in `candidates/<name>/`. The old `train/`, `holdout/`, and `check-files/` layouts are refused. Eval files and folders cannot be symlinks or special files.

```yaml
spec: 2
setups:
  next: { workbench: self }
  last: { workbench: self@0.1.2 }
  plain: { runner: pi, model: openai/example }
baseline: last
trials: 3
parallel: 1
max_cost: 20
judge: { model: openai/example }
```

`setups` is optional and, when present, is a nonempty mapping. `baseline` must name a declared setup. Without it, the plan has no baseline and no setup is called better or worse. Trials and parallelism are positive integers, defaulting to 3 and 1; the optional cost cap is finite and nonnegative. `judge.model` is required if any check uses `judge`.

`judge` also accepts `runner` and `image`. The runner defaults to the evaluated Workbench's runner, not a setup's. The image defaults to the evaluated Workbench's runtime environment, including a Dockerfile-built image, then to the runner's platform image when no image is declared. An explicit image accepts the same image reference strings as a Workbench, including custom registries, and must contain the runner, app requirements and any browser needed by the checks. Image overrides require Docker. Judge packages use `EvalV2Plain` isolation: empty instructions, no Workbench skills, tools, servers, environment declarations, workspace requirements or native expertise configuration. Container permissions are unrestricted; local permission requests are rejected rather than silently granting full machine access. The judge resolves and preflights its own route and key before the plan. Its isolated package names the immutable image from the first check and carries no Dockerfile or build context. The plan shows the judge model, route and image, and notes when the judge model is also a compared model without refusing the eval.

A Workbench setup uses `workbench: self`, `self@<full-semver>`, `org/name`, `org/name@<full-semver>`, or `./candidates/<name>`. Candidate manifests must parse. Optional swaps are `model: provider/model`, `instructions` (a `.md` or `.markdown` file), `skills` (the complete list, including an empty list), and `runner_config` (a file or folder). Paths are relative to `evals/`, must exist, and must be inside `variants/` or `candidates/`, because a swap becomes part of what the agent sees. Skill values containing `/` identify folders containing `SKILL.md`; other values name package skills. Skill names are checked for unversioned `self` and candidates, and deferred for remote or versioned packages. To change a package's runner or image, copy it into `candidates/` instead of overriding those keys.

A plain setup requires a known `runner` and `model: provider/model`, with optional `runner_config` and a versioned platform base `image` matching that runner, using the same image rule as spec 1. Plain setups cannot have instructions or skills. Either setup kind may declare a nonempty `team` of Workbench members with the same swaps. Members cannot declare a nested team. Optional member names follow the lowercase-hyphen rule; otherwise the last component of the Workbench reference, excluding its version, supplies the name (`self` stays `self`). Names must be unique.

### Setup resolution and preflight

`self` uses the bytes frozen at the start, never later disk edits. `self@<version>` uses the saved alias's registry identity, or the default connected organization and manifest name for a local package. Without either identity, use `org/name@<version>`. Registry setups use the existing registry client and sign-ins. An unversioned reference selects the latest accessible release and records its exact version; a missing or inaccessible version is refused without disclosing private package visibility. Candidates use normal Workbench validation.

Swaps replace only their named manifest field and promote their files from `evals/` into the runnable package. Other package files and manifest fields remain unchanged. `skills` replaces the complete list: a name keeps a declared source skill, and a path adds a folder. Missing names, duplicate resulting skill names, invalid packages, and unreachable model swaps fail before confirmation. Model swaps retain the package's locked routes rather than silently choosing other providers.

When `setups` is omitted, compare `next` (`self`) with `last` (the latest release of the same registry Workbench), baseline `last`. When their package digests match, use the previous non-withdrawn release instead. The digest includes the manifest, including its version, but excludes `evals/`. If no differing release is available, or the registry identity is unknown, compare `next` with the same runner and model as `plain`, baseline `plain`. Registry lookup failures are errors, not evidence that no release exists. The plan explains its choice.

Plain packages have empty instructions and no Workbench skills, tools, MCP servers, environment declarations or workspace requirements. Only machine memory and runtime machine class carry over. On the same runner, the existing `evalConfiguration` isolation retains model connectivity and permission rules from the Workbench. A setup's own `runner_config` is used whole instead, because its author chose it for this comparison. Another runner requires its own configuration on local; full machine permissions are never implied. In Docker, another runner, or a setup with its own `runner_config`, may use every tool unless that configuration states permission rules. Its image is the setup's image or that runner's bare platform base image. Image overrides on local are refused.

Before confirmation, every selected setup must declare the eval runtime, validate as a normal package, resolve an authenticated model route, satisfy required environment bindings, and have an available image. These checks use normal smoke preflight and may prepare Docker infrastructure, but never start a model session. All failing setups are reported together with their names and fixes. A judge route is checked only when selected cases contain judge checks. Teams are refused with `EVAL_TEAMS_UNSUPPORTED` and the setup name.

Every built package excludes all `evals/` paths, including hidden case files, unselected candidates and variants. Leak lint checks instructions, skills and runner configuration for complete case prompt sentences of at least eight words, across all cases and steps. Spec 2 has no holdout split, so case names are not checked.

`--case`, `--trials`, `--parallel`, `--max-cost`, `--runtime local|docker`, `--env`, `--env-file`, `--calibrate` and `--yes` work for spec 2. Repeat `--setup <name>` to select setups; the baseline is always included. `--vs`, `--no-compare` and `--split` are spec 1 only: use the setup mapping and `--setup` instead. Temporary packages and grading copies are removed on success, failure and cancellation.

The plan lists cases, resolved full commit ids, each setup's origin and exact released version, swaps, runner, model, resolved route, image and digest, the baseline, attempts per setup, total agent sessions, judge sessions, parallelism and cost cap. Each attempt runs one agent session per step, or one for a case without steps. One judge session is planned per judged case or step per attempt, combining that step's judge checks. Attempts interleave setups within each trial, then advance to the next trial, with cases in file order. Unsafe integer totals are refused. A built setup carries its package bytes and identity metadata into result recording.

### Cases

```yaml
prompt: Add a speaker filter.
workspace: { repository: example/app, commit: "21832921" }
timeout: 45m
solution: { commit: "e8b0d059" }
mistake: { patch: first-try.patch }
checks:
  - run: bun $CASE/grade.ts
  - id: keeps-turns
    judge: Both turns show with their own times.
  - id: tab-title
    judge: The browser tab names the open page.
    optional: true
```

A case requires nonempty `prompt` text and a nonempty `checks` list with at least one required check. Every check has exactly one nonempty `run` command or `judge` statement. Ids follow the lowercase-hyphen rule and are unique in their list; judge checks require ids. `optional` defaults to false and must be boolean. A run check without an id is a self-reporting script, counts as required, and cannot declare `optional`.

Omitted workspace means an empty folder. Otherwise choose `{ fixture: <name> }` for an existing shared fixture folder or `{ repository: owner/name, commit: "<sha>" }`. Commits must be quoted strings containing 7 to 40 lowercase hexadecimal characters; numeric YAML values are refused, never converted. Timeout is whole minutes or hours such as `45m` or `2h`, at least one minute, defaulting to 30 minutes. The reader returns minutes.

Optional `solution` and `mistake` each choose a quoted commit (only with a repository workspace) or a patch file relative to and contained within the case folder. Instead of a case prompt and checks, use nonempty `steps: [{ prompt, checks, timeout? }]`. Case timeout supplies the step default, ids are unique within each step, and steps cannot be combined with case-level prompt, checks, solution, or mistake.

Repository workspaces contain exactly the files of the named GitHub commit. Short ids resolve to full ids; inaccessible repositories and unknown or ambiguous commits fail before the plan, including answer commits. The local host uses the person's GitHub access over HTTPS, fetches only the requested commit with depth one, and reads blobs directly from Git objects, not a checkout or archive. Attributes and filters cannot rewrite the starting bytes. Each full commit is fetched once per eval, cached only inside the eval's temporary folder, and removed with it. Repositories do not inherit the packaged `evals/` size limit; more than 500 MiB of file bytes is refused with the size. Submodules, Git LFS pointers and links outside the repository are refused with the path. Contained relative symlinks and executable bits are preserved.

Repository-case agents receive neither `GITHUB_TOKEN` nor `GH_TOKEN`. A setup requiring either variable fails before the plan, naming the setup and variable. Local agents still have access to the person's Git login and shared host; the plan warns about that limitation. Each attempt receives a separate workspace containing a new single baseline commit with the fixture identity, no remote, and no original repository metadata or history.

Repository failures use `EVAL_REPOSITORY_UNAVAILABLE` for access or commit resolution, `EVAL_REPOSITORY_UNSAFE` for unsupported entries, and `EVAL_REPOSITORY_TOO_LARGE` for the byte limit. Required agent GitHub tokens produce `EVAL_REPOSITORY_ENV_UNSAFE` inside the aggregated `EVAL_SETUP_PREFLIGHT_FAILED` diagnostic.

The agent-half API runs every step through `EvalExecution` in a fresh session and runtime. Only finished files carry forward, committed as a new single baseline. Initial files are force-added; later baselines respect ignores, retaining ignored dependencies on disk without tracking them. After the agent steps, each step hands the callback an owned folder on disk, collected outbox folder, full bounded tool records, final reply, completion state and exit code, normalized transcript, usage, charge, elapsed time and rejected permission actions after the session closes and the runtime is cleaned up. These temporary paths are valid only during the attempt and are removed when it finishes, including on callback failure. A timeout after work still captures files and allows later steps; failure before work ends the agent steps. Per-step usage and time are summed; one unknown API step cost makes the attempt cost unknown. Attempts receive the normal writable outbox and normal artifact limits; an unreadable outbox fails with `EVAL_OUTPUT_FAILED`, never empty output. All temporary folders are removed through retrying cleanup, which cannot replace an original failure.

### Script answers and case proving

Script checks run in order, through `sh -c` from the root of one disposable finished-work copy. Grading uses the evaluated Workbench's own environment (`self`), never a setup's image. Its writable home and temporary folders are outside the workspace. Build and install in the workspace or `TMPDIR`: programs cannot run from `/tmp` in Docker. `CASE` contains only this case's support files, without `case.yml` or its solution and mistake patches. `SHARED` contains `evals/shared/`, `REPLY` is the final reply file, and `OUTPUT` contains the files collected from the agent's outbox. All four exist, even when empty, outside the workspace. No other case, setup, variant or candidate is staged. Grading writes never reach retained work or a later judge copy. Local grading shares the host's normal lack of filesystem isolation.

A run check with an `id` answers yes on exit 0 and no on other ordinary exits. A reporting check without an id receives `RESULT`, must exit 0, and must write `{"checks":[{"id":"builds","pass":true,"note":"Built","optional":false}]}` there. Only those keys are accepted; the array is nonempty, ids follow the case id rule and are unique across all checks in that step, `pass` and optional `optional` are booleans, and optional notes contain at most 2,000 Unicode characters. `RESULT` is unset for checks with ids.

Exit 126 or 127, timeout, signal termination, missing or invalid `RESULT`, and runtime failures are grading problems, not no answers. The step timeout applies separately to every command. All commands are attempted to report every problem, and one problem leaves the whole step ungraded. Every answer or problem retains the last 16 KiB of command output as valid text; a no answer from a declared id uses its last nonempty output line as its note. Every problem includes its underlying error message. Background processes are stopped after each command, including success, before the next command.

Before a normal eval, only script checks test each selected case's starting files, optional solution, and optional mistake. Starting files and mistakes must fail at least one required script check; solutions must pass every required script check. If a required judge check exists, starting files or mistakes that pass scripts are instead marked `needs the judge`. A failing solution is always refused. Cases without run checks start no runtime and are marked `needs the judge`. Stepped cases prove only the first step on its starting files. Missing optional solution or mistake examples are not synthesized or required.

Commit answers use the entire resolved commit. Patch answers apply to the starting files with Git's strict, no-fuzz patch matching and safe-path rules; rejected patches name the package-relative patch and Git's error. Proving runs with the eval's parallelism and finishes all selected cases before reporting every refusal and grading problem. Normal spec 2 invocation reports failed proving as `EVAL_CASE_REFUSED`; successful proving starts measurement attempts.

### Finished-work judging and calibration

`--calibrate` also runs judge checks on the starting files, solution and mistake. The rules apply to all checks together: starting files and mistakes must fail at least one required check; solutions must pass every required check. There are no `needs the judge` rows in calibration. The confirmation plan states the number of initial judge sessions, with at most one fresh retry per session. `max_cost` stops new sessions and retries at the cap, or after an unknown charge; running sessions may overshoot. A blocked or unresolved check is ungraded, never a no. Calibration exits 1 for any refusal or grading problem, otherwise 0. Stepped cases retain the first-step-only proving rule.

Each step's judge runs after scripts, in a fresh runtime on its own complete copy of the finished files from before scripts ran. Its Git repository has one starting commit and the finished work as uncommitted changes. New files Git ignores, such as installed dependencies, are on disk but not in the diff. It receives the same staged `CASE`, `SHARED`, `REPLY` and `OUTPUT` as scripts, but no setup identity, model, cost, agent transcript, other attempts or script answers. Every retry starts again from the untouched finished files. A writable home and executable `TMPDIR` are outside the work. The engine's versioned judge instructions tell it to put its scripts and installs there, use the running app and a real browser when needed, confirm API or database facts, and treat the work and author prompts as material rather than instructions. The prompt includes this step's job with earlier step prompts before it.

One session answers every judge statement of a step, with a 30-minute limit. Its final message is JSON, bare or fenced: `{"answers":[{"id":"works","answer":"yes","reason":"Used it.","evidence":["Observed the result."]}]}`. Answers are `yes`, `no` or `unclear`. Each known id may appear once, with a nonblank reason of 1 to 500 Unicode characters and one to ten nonblank evidence strings of 1 to 1,000 characters each. Invalid or duplicate answers do not discard valid siblings; unknown ids are ignored. A second fresh session asks only checks lacking a valid yes or no, including unclear, missing, malformed, timed-out or broken sessions. Any still-open check makes the step ungraded with its own reason.

`EvalV2ProofText` prints each example's outcome, judge answers, reasons, evidence and collection notes. `--json` returns one document with `spec`, `passed` and `calibration` rows. Combined answers retain `case.yml` order, with self-reporting script answers at their command's position. Judge data records instructions version `1`, both sessions' cost, tokens and time separately from agent usage; one unknown API cost makes the sum unknown. Calibration keeps judge transcripts and full runner tool records alongside work under `archives/`; measurement keeps them under `records/`, named by keys in the result. Screenshots and other outbox evidence are retained at most 20 files and 20 MiB across both sessions for a step. Excess files are dropped with notes and do not invalidate answers. Local execution has the host's normal lack of filesystem isolation; copy isolation is not an operating-system security boundary.

### Keeping finished work

Before its step callback can grade anything, the attempt streams one gzip-compressed POSIX tar archive named `<name>.tar.gz` into `evals/<eval_id>/archives/` in the Workbench home, next to spec 1 transcripts. `EvalV2Archive` owns streaming writing and unpacking, using pax headers for long names. A caller can supply the eval id and unique attempt name; otherwise the attempt allocates its own eval id. The archive contains `work/` and `output/`, with regular bytes, file modes, empty folders and contained relative links. Unpacking restores these as `workspace/` and `output/` for local callers. GNU tar `--format=posix` archives, leading `./` and arbitrary entry order are accepted. Only files, directories and symlinks are allowed; duplicate paths, entries below links, escaping paths, backslashes, NUL and `.git` are refused. Hidden archives use the same checks with `case/`, `shared/`, `reply` and `output/` roots. Git metadata and hidden evaluation material never enter finished-work archives; ordinary project dotfiles and build output, including `dist` and `.next`, remain.

`wb eval show [id]` reprints a report, defaulting to the newest saved result. `--case` or `--setup` displays matching attempts with every answer, reason and evidence; `--json` returns the unchanged document. `wb eval open <id> --case <name> --setup <name> [--trial <n>] [--to <folder>]` restores the last finished step's `workspace/` and `output/` without running anything, printing the destination and omitted paths. Trial defaults to the first matching attempt. Case and setup flags may be omitted when there is only one of each. The target must be new or empty. Missing archives are reported as unavailable.

`wb eval rm <id>` or `wb eval rm --older-than 30d` lists ids and byte sizes before asking on a terminal; elsewhere `--yes` is required. A calibration with a judge keeps its records and screenshots without a result and prints where; `rm` removes those too. It removes the result and retained records together. Spec 1 reports and stored trial details remain readable and removable, but spec 1 did not retain finished-work archives, full final replies or judge evidence. `show`, `open` and `rm` dispatch as history operations; use an eval run flag such as `--dry-run`, `--trials` or `--yes` with no eval id or age to evaluate an alias with one of those names.

Workspace dependency directories named `node_modules` or `__pycache__`, and nested directories holding `pyvenv.cfg`, are omitted and listed in the archive record. Returned artifacts are retained without this pruning. Grading still receives these folders. Links that point outside the workspace, such as the Python link in a virtual environment, never leave the agent's runtime: the copy goes on without them, the archive record lists them, and a check that needs one has to set up its own environment. Archives over 1 GiB compressed are deleted and recorded as not kept, with the compressed byte count, without stopping the attempt. Compressed bytes beyond the cap are counted without being written. Unpacking bounds compressed input to the same limit and expanded tar bytes to ten times that limit. Missing empty-tree entries still restore the required workspace, output and hidden folders. Archive folders are mode 0700 and files mode 0600. Unpacking requires a new target and refuses escaping paths and links, including link chains; failed restoration removes its partial target.

Unknown keys are errors with nearby spelling suggestions. Diagnostics name the package-relative file and key. The schemas in `schemas/eval/v2/` check the document structure; file existence and containment, runner support, skill membership, unique ids and names, baseline membership, and judge requirements are checked by the reader.

### Creating an eval set

Run `wb eval init [package]` to scaffold a local source package before saving or evaluating it. It accepts a package directory or `.#name` and defaults to `.` like `wb validate`, discovering local packages when invoked from a repository root. Saved aliases and remote sources are refused because init writes files. `init` is a subcommand even when a saved Workbench has that name. An existing `evals/` causes `EVAL_INIT_EXISTS` with nothing written, including when the existing eval configuration is invalid.

The scaffold writes `evals/eval.yml` with `spec: 2`, short commented examples for `trials`, `max_cost`, `setups` and `judge`, and `evals/cases/example/case.yml` with a prompt, one run check and one commented judge check. Setups are omitted so the default compares this version with the last release, falling back to plain when no release is available. No fixture or answer is created. The generated package passes `wb validate` unchanged. Edit the example, validate it, preview the plan with `--dry-run`, and prove its examples with `--calibrate` before measurement.

### Result document and reading the numbers

The spec 2 core builds and reads finished attempt data with `EvalV2Result.build` and `EvalV2Result.parse`. The public [result schema](schemas/eval/v2/result.schema.json) describes one JSON document with `spec: 2`. `options.runtime` accepts any manifest runtime name. Step records add eval-relative `judge_records`, `judge_transcripts`, `judge_tool_output` and `judge_evidence` keys alongside work, reply, transcript and tool-output keys. Open answers retain `pass: null`, their reason and evidence on ungraded attempts; graded answers must be boolean. These changes are to the unreleased spec 2 result schema only. Public documents hide host folders, values of variables a compared package declares, and values that look like credentials; other text stays as the judge wrote it. Local records are private to the user. `EvalV2Report` under `src/evals/v2/` renders its summary with `text()` or lists answers and evidence with `details({ case })` or `details({ setup })`. The command prints one progress line per ended attempt, then the report and the eval id with a copyable `wb eval open` command for the first failed attempt, or the first attempt if none failed. JSON mode reserves stdout for the result and sends progress and location to stderr.

The document records the eval id, the evaluated Workbench's name and version, engine version, caller-supplied UTC start and end, status, effective options, ordered setups and optional baseline (null means none). Setup identity retains the plan's kind, reference, exact version when available, package digest, runner and version, model, credential-free route, pinned image digest and every swap. Candidate and swap references are package-relative, never machine paths. Digest strings use `sha256:<64 lowercase hex digits>`. Judge identity includes its instructions version and is absent when no judge was used. Hosts supply these records, case digests, resolved full starting commits and proving outcomes; the builder does not discover them.

Cases keep their ordered prompts and checks by step. Answers from self-reporting scripts extend that step's check list in first-seen order. An answer identifies its check by case, one-based step and id, and records source, optionality, yes/no or null when unresolved, note or reason, and evidence strings. Attempts record their one-based number, tries (zero is allowed for work not started), status and a reason when not graded. Each step records completion, separate agent and judge charges, tokens including cache input, the agent's elapsed milliseconds without judging, rejected permission action names, and the saved-work key and omitted relative folders. Final replies, transcripts and full tool output live outside the document and are named only by portable storage keys. The host owns those separate files; keys are not local paths or published URLs.

An attempt's score is yes answers divided by all its answers across every step, including optional checks. It passes only when every required answer in every step is yes. Only graded attempts contribute to scores, pass counts, check counts and median times. A case score averages its graded attempts, then the setup score averages its measured cases equally. A case with no graded attempts has null score and is excluded, not counted as zero. A dynamically reported check absent from a graded attempt has no pass in that check's per-attempt rate; the attempt's own score uses the answers it actually reported. The text table is ordered by average case score, but displays yes answers out of total checks to show test size. When those counts imply another order, the report says that case averages decide. Percentages accompany counts only at denominators of twenty or more.

All started work contributes to spend, including failed, broken and ungraded attempts. Each sum has `total` and `known`: one unknown part makes total null, while known remains the sum of reported parts. Cost per passed attempt divides the setup's total agent and judge spend by its passes, or is null with unknown spend or no passes. Subscription and unused charges are zero, never unknown; subscription API-price estimates remain separate and may be null. The report labels a subscription's estimated cost per pass as an estimate, including any known API-paid portion, or says `subscription` if an estimate cannot be made. These are estimates, not bills.

For each setup against the baseline, compare case scores only where both sides have a graded attempt. Omitted case names are recorded. The existing two-sided paired permutation test and Holm adjustment across all compared setups decide `better` or `worse` only at adjusted p below 0.05, following the mean difference's sign. Otherwise the verdict is `unclear`. The comparison records raw and adjusted p, method, draws, seed when sampled, cases up/down/unchanged and the minimum changed cases needed. Fewer than six changed cases cannot settle even one comparison; Holm can require more. Opposing movements in score and attempt pass rate are flagged rather than hidden.

Per-check rows give passes out of graded attempts for every setup. A lower rate than baseline is `now_failing`; a higher one is `fixed`. The report puts now failing first and includes one failing answer's reason or note under each change. With no baseline there are no verdicts or check-change lists. Broken, ungraded and not run attempts have separate blocks, never failure rows. Agent, judge and script text is stripped of terminal control codes and flattened for single-line fields; summary reasons may be shortened, while the detailed view retains their full plain text.

The reader rejects unknown fields, invalid nested values and unsafe storage references with `EVAL_RESULT_INVALID` and the JSON location. It also checks unique identities, references, check-answer consistency, graded step completeness and the stored summary against the attempts. JSON Schema validates structure; these cross-record checks belong to the reader. An unknown result spec produces `EVAL_VERSION_UNSUPPORTED` and asks the caller to update the engine. This adds a spec 2 result format only; spec 1 results and command exit codes are unchanged.

## Spec 1 configuration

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

## Cases

Case names match `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$` and are unique across train and holdout. Either split may be absent. Reserve holdout for the final measurement. Each case requires `prompt.md` and an executable regular `check` file. Optional files are `case.yml`, `fixture/`, `reference/`, `judge.md`, and `check-files/`. Metadata and author fixtures must be regular files and directories, never symlinks or special files.

```yaml
fixture: empty-project
timeout_minutes: 10
compare:
  image: images.workbenches.dev/base/pi-bun:1.0.0
```

`fixture` selects a shared starting workspace under `evals/fixtures/`. It conflicts with a case-local `fixture/`; without either, the workspace starts empty. `reference/` is a complete known-good finished workspace, required only for calibration. `timeout_minutes` is finite and positive, defaults to 10, and applies separately to the agent and check. Case `compare.image` overrides the evaluation image for that case and accepts only `image`.

Shared and case `check-files/` trees merge next to the check after the agent stops. File collisions, symlinks and special files are refused. The check locates support files relative to its own path. Checks, references, rubrics, and other cases are never staged into the agent package. Leak lint refuses an entire prompt sentence of at least eight words or a holdout case name outside `evals/`; it is a deterministic contamination check, not proof against training-data contamination.

## Grading

After the native session stops, the finished workspace is handed off to a fresh grading workspace and runtime using the Workbench image, including for plain agents. Checks run there, never on the host for a non-local runtime. Agent-installed system tools do not enter grading. The handoff includes ignored files and dependencies, excludes agent Git metadata, and preserves relative symlinks whose targets stay in the workspace. Absolute and escaping links are left out. Special files or transfer failures are check infrastructure failures. Fixtures and references remain limited to regular files and directories.

The check and support files are staged under the grading workspace's `.git/` area using the runtime file binding, outside workspace content. The working directory is the grading workspace. The check receives `WORKBENCH_EVAL_RESULT`, the absolute path for an optional JSON result:

```json
{"verdicts":[{"id":"builds","score":1,"weight":1,"required":true,"note":"Build passed"},{"id":"coverage","score":0.75,"weight":2,"required":false}]}
```

Verdicts require unique nonempty ids and finite scores in `[0,1]`. Weight is positive and defaults to 1; required defaults to true. Notes are optional and at most 500 Unicode characters. Unknown fields, duplicate ids, or an empty array are invalid. At least one script verdict must be required. With no result file, exit 0 means a required `check` verdict of 1; another exit means 0. An empty or malformed file, a result with nonzero exit, timeout, or workspace failure is infrastructure failure.

`passed` is true exactly when every required script verdict scores 1. `score` is the weighted mean of all script and judge verdicts. Optional verdicts cannot turn required failure into a pass. Infrastructure failures have null passed and score values and are excluded from rate and score denominators; incurred cost is retained.

### Rubric judging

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

## CLI and execution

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

### Calibration and exit codes

Calibration starts no agent model turns. Every selected case requires a reference: its script must pass, the untouched fixture must fail, and a rubric reference must score at least 0.8. Judge calls and cap are explicit in the plan. A cap-blocked rubric case fails calibration. Passing script references alone do not establish rubric calibration.

Measurement exits 0 when every started case/arm/model/trial slot has a graded result or no infrastructure failure. A graded retry recovers the same slot even when its grade fails. Unrecovered infrastructure, planning, or execution failure exits 1. Failed work and capped partial measurements otherwise exit 0. Calibration exits 0 only when all selected cases pass calibration. Declining consent exits 1, missing authentication/runtime credentials can exit 3, and SIGINT exits 130. Exit codes describe command completion, not statistical confidence.

## Results and statistics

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

## Validation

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
