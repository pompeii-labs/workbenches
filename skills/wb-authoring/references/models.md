# Models and provider routes

Write the newest spec your installed `wb` supports: `wb init` scaffolds it and `wb validate` rejects anything else.

## Choosing the model

`model.id` is provider-neutral: `lab/model`, for example `anthropic/claude-opus-5-5` or `openai/gpt-5.6-terra`. It must exist in the model catalog; `wb init --model <id>` rejects unknown ids, and `wb view` shows the resolved routes.

Pick the model from trial evidence on this Workbench's real tasks (see `trials.md`). Until there is evidence, keep the existing choice and report it as unevaluated. Cost matters: report cost per working result, not per run.

## Routes: leave them out by default

```yaml
model:
  id: anthropic/claude-opus-5-5
```

With no `routes`, every provider that serves the model is allowed, the lab's own provider first. A consumer with an Anthropic key, an OpenRouter key, or a Vercel AI Gateway key can all run it. This is the right default: consumers should never be stuck because they lack one particular provider's key.

Add `routes` only when a provider must be excluded or ordered, for example a provider whose serving of the model is known to break the work:

```yaml
model:
  id: anthropic/claude-opus-5-5
  routes:
    - provider: anthropic
    - provider: openrouter
```

Rules:

- Only listed providers are allowed, in this order.
- Each provider must serve the model. Duplicate providers are an error.
- `model` inside a route overrides the provider-native id, for providers that name it differently.
- A model the catalog does not know needs explicit route `model` ids and a packaged `runner_config` describing it to the runner.

## How consumers authenticate

Authentication has two kinds: native runner sign-in and provider keys. The engine first tries an existing native sign-in inside the runtime, then keys in model-maker, OpenRouter, declared-route order, restricted to allowed routes. Inherited keys win over saved keys. `--auth native` requires native sign-in; `--auth <provider>` requires that provider's key, without fallback. `wb auth key` saves private keys, `wb auth status` explains selection, and `wb auth signin` drives native login on local or Docker. E2B and Daytona use keys only from the reference CLI; native there is a feature of the optional workbenches.dev service. Only the selected key, declared environment, engine bindings, and runtime-appropriate process basics reach the runner. The package declares names only.

When writing the Workbench's description or README, name the providers it was trialed with, so consumers know which keys are proven.

## Runner choice

- `opencode`: the default. Supports remote MCP servers, permission config in `opencode.json`, and OpenCode's native sign-in (including a ChatGPT subscription for OpenAI models). OpenCode 1 (npm `opencode-ai`) is the supported release. OpenCode 2 (npm `@opencode/cli`, 2.2.2 or newer) is experimental and still changes between releases, so pin it and rerun the Workbench before moving the pin. On OpenCode 2, MCP servers in `runner_config` need `"codemode": false` (see `permissions.md`); questions support unconditional string and multiselect fields; the first prompt waits for configured MCP servers; local sessions and sign-ins stay in the consumer's OpenCode database; and `--dry-run` still shows OpenCode 1's arguments. On OpenCode 2.2.3 or newer, an Anthropic route can use native Claude Agent authentication when Claude Code is installed and signed in inside local or Docker. The manifest's exact model id is preserved.
- `pi`: supports remote HTTP MCP servers through Pi's built-in MCP support; a Workbench declaring `mcps` needs Pi 0.99 or newer. Workbench stages `mcp.json` in its private agent directory with `exposure: "direct"`, keeping header environment references unexpanded. Native extension dialogs provide questions; Pi has no permission protocol and runs tools without approval. Needs a directory `runner_config`, and first-run sign-in inside a run is not available; give consumers env keys.
- `claude-code`: the same `lab/model` ids and catalog as every runner, routed through Anthropic, OpenRouter, or Vercel AI Gateway. Supports remote MCP servers, mid-turn steering, and a JSON-file `runner_config` (see `permissions.md`). Native sign-in is available from the CLI on local and inside Docker through Claude Code's own prompt. E2B and Daytona use keys only from the reference CLI; native there is a feature of the optional workbenches.dev service.
