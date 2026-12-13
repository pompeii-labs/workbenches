# Trials

Validation and smoke show that a package runs. `wb eval` measures whether it is worth running.

## Before spending

Get the owner's approval and a budget before model calls. Run `wb eval init .#name` (or a local package directory) to scaffold spec 2 `evals/eval.yml` and `evals/cases/example/case.yml`, then run `wb validate` unchanged. It refuses existing evals, saved aliases, and remote sources. The scaffold has commented trial, cost, setup and judge settings, a prompt, one run check and one commented judge check. Omitted setups compare this version with the last release, falling back to plain. Spec 2 currently resolves repository commits and setup packages, prints a plan and stops; it does not run or calibrate yet. Existing spec 1 evals still execute: use `evals/train/` and `evals/holdout/`, executable checks and optional `judge.md` rubrics. See the engine's EVALS.md for both formats.

## Measure existing spec 1 evals

Save the package, then run `wb eval <alias> --trials 3 --max-cost <approved-usd> --yes`. Without `--yes`, the engine asks for consent to a plan showing all arms and total agent runs. Repeat `--vs provider/model` for several comparison models, or use `--no-compare` for Workbench-only diagnosis. CLI run settings override eval defaults. `--calibrate` checks known-good references and untouched fixtures without agent calls; rubric references still call the judge.

Every trial gets the same prompt and starting files. The engine strips plain expertise while preserving selected model connectivity and permission rules, rejects prompts, pins routes/images, and isolates grading. Docker measures expertise and runtime; local measures expertise only. A cost cap stops new trials but active work may overshoot.

## Read the result

`passed` means every required check scored 1. Compare pass rate and its Wilson interval, score, total spend, cost/pass, median time, and failure notes. Infrastructure failures retain cost but are excluded from pass/score denominators. A failed work trial is never rerun until it passes. Paired case permutation tests measure differences; Holm adjustment handles multiple models. The report derives the minimum differing cases needed for significance instead of declaring a winner from repeated trials on too few cases.

## Iterate

Read each trial's `transcript` path relative to the result directory to see the color-free human run transcript, including recovery turns. Failures rows print the first failing trial's path. Infrastructure attempts keep separate files; judge calls are excluded.

Classify each failed trial: missing rule, missing procedure/reference, gate gap, missing template/tool/binding, or a model that cannot do the work. Make the smallest general fix, never encode a case's wording or answer. Validate, smoke, and rerun affected train cases before measuring holdout. Report per-arm trials, passes, spend, cost/pass, failure causes, statistical uncertainty, changes made, and what still fails.
