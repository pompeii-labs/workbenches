# Trials

Validation and smoke show that a package runs. `wb eval` shows whether it is worth running, and whether a change made it better. The complete guide is `EVALS.md` in the engine's repository.

## Write the cases

Write three to five before you polish the instructions. `wb eval init .#name` creates `evals/` with one example, and `wb validate` checks it.

- Use real requests in the words a person typed, with real starting files: a repository at a commit, or a small project.
- Ask what the person would check if they received this work. Each answer is one yes or no question.
- Use a `run` check for facts and a `judge` check for what a person would see or read. Say what to do and what must or must not happen, so there is only one way to read it.
- A check asks for the result, never for a method or for a rule of the Workbench.
- A correction is the best case there is. Start from the commit before the work, put the corrected work in `solution` and the first attempt in `mistake`.
- Include a case the plain model gets wrong. If every setup passes everything, the cases teach nothing.
- Don't use a repository the Workbench was written from or tuned on.

Without `setups`, an eval compares this version with the last release. Add setups to compare models, instructions, skills or configurations. Change one thing per setup.

## Run it

Get the owner's approval and a budget before any model call.

1. `wb eval <alias> --dry-run` shows the plan and starts nothing.
2. `wb eval <alias> --calibrate --max-cost <usd> --yes` proves the cases. The starting files and the mistake must fail, and the solution must pass. Repeat it for a new judge check: an answer that changes means the sentence is unclear.
3. `wb eval <alias> --trials 1 --max-cost <usd> --yes` finds broken checks cheaply.
4. `wb eval <alias> --max-cost <usd> --yes` measures it, three attempts each by default.

Docker measures the expertise and its environment. Local measures only the expertise. A pushed version can also run on workbenches.dev with `--cloud`.

## Read the result

Start with `wb eval show <id> --failures`, and open some of the work with `wb eval open <id> --case <case> --setup <setup>`, passes included. Check that each no is fair before you believe a number.

The result names a winner: most correct first, then cheapest per pass, then fastest. It is marked early until enough cases prove it, at least six for two setups. An early winner is a good guess, so also report which checks were fixed or broke. Compare cost per pass, not the price per token. Broken and ungraded attempts count in the cost and never as failures.

## Improve

Find the cause of each failure: a missing rule, a missing procedure or reference, a gap in the gate, a missing template or tool, or a model that can't do the work. Make the smallest general fix. Never copy a case's wording or answer into the package. Remove what doesn't help: a setup without a skill shows what that skill is worth.

Then run the whole eval again. Never rerun one attempt until it passes, and never mix versions in one number. Report the winner, passes, score, cost per pass, what was fixed, what broke, and what still fails.

Evals with `spec: 1` still run. They use `--vs provider/model` and `train` and `holdout` folders instead of setups.
