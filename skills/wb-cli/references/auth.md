# Authentication

Authentication has two kinds: a runner's native sign-in and a provider API key. The Workbench locks its runner, model, and allowed routes. Authentication chooses credentials for one invocation, without changing the package or saving a route preference.

## Selection order

Without `--auth`, the engine first probes an existing native sign-in inside the selected runtime. If none covers the model, it tries available keys in model-maker, OpenRouter, then declared-route order, restricted to the manifest's allowed routes. For each provider, an inherited nonempty key wins over a key saved with `wb auth key`.

`--auth native` requires native sign-in and never falls back to a key. `--auth <provider>` requires that provider's key and never falls back to a native login or another provider. An unavailable or disallowed selection fails with the reason. `run`, `resume`, and a continuation through `send` accept `--auth`; an override cannot change an active execution.

## Commands

```sh
wb auth key openai
wb auth key openrouter --stdin
wb auth key openrouter --remove
wb auth status
wb auth status project-core --runtime docker
wb auth signin claude-code
wb auth signin opencode --runtime docker --workbench project-core
wb run project-core --auth native --task "Review the migration"
wb run project-core --auth openrouter --task "Review the migration"
```

`wb auth key <provider>` reads a key with a hidden terminal prompt or explicit `--stdin` and saves it in the private Workbench key store. `--remove` removes it. A key is a bare value, never a `NAME=value` assignment. Provider keys can instead come from inherited variables, `--env-file`, or `--env`; prefer inherited variables or an env file to keep values out of shell history.

`wb auth status` reports names and availability, never values. With a saved Workbench it explains which allowed authentication is selected and why. `wb auth signin <runner>` drives the runner's own command-line login ahead of a task. Local is the default; Docker needs `--workbench <alias>` to select its image. Pi has no command-line sign-in, so sign in through Pi itself on local or use a key.

E2B and Daytona provisioning keys come from host environment `E2B_API_KEY` and `DAYTONA_API_KEY`, or from `wb auth key e2b` and `wb auth key daytona`, with the environment winning. They stay on the host, separate from model keys, and never enter the sandbox or a run.

## Pending authentication

A detached run without credentials can report `needs_auth` through `wb wait --json`. Its `authentication.requested` event has a request id, offered options, and a 30-minute deadline. Only answer the pending request id. Answer `native` to start an offered native sign-in. Follow its URL; when `sign_in.needs_code` is true, supply the one-time code through the existing answer channel. A device flow may also report `user_code`. While the person finishes a started sign-in, `wait --after` past its latest report blocks until it changes, completes, or expires. To use a newly available key instead, answer `retry`, which rechecks keys without switching to native sign-in. Completion emits `authentication.completed` and the same run continues. Expiry or cancellation stops the login process.

The one-time code is written once to the native sign-in process. It is not emitted in events, logged, or echoed in a receipt; the authentication control payload is scrubbed when settled. Never send a provider key, password, or runner credential file as an answer. Foreground runs present the same choices and hide code input.

## Environment and login locations

Only the selected provider key reaches the runner. Keys for other model routes are removed when a key is selected. Native selection removes provider keys so they cannot bill the native run. The run also receives manifest-declared environment, engine-owned bindings, and runtime-appropriate process basics; ambient unrelated secrets are filtered. A sign-in token in the environment, such as `CLAUDE_CODE_OAUTH_TOKEN`, never reaches a run. Sandbox provisioning keys stay in the host control plane.

Workbench owns one login folder per person per machine, `~/.workbench/logins`, and every local and Docker run on the machine uses it. One sign-in per runner therefore serves local runs, Docker runs, and worker runs on that machine. A run never reads the person's own runner login, settings, or hooks. Claude Code on a Mac is the one exception: its Mac login lives in the keychain, which no container can read, so its Docker runs keep a second login under `~/.workbench/logins/docker`, made once per Mac.

| Runtime | Native login location and support |
| --- | --- |
| `local` | The login place, with the runner's variables pointing into it. Native CLI sign-in is available when the runner exposes it. |
| `docker` | The login place, mounted read-write at `/workbench-credentials`. Containers run as the host user. |
| `e2b`, `daytona` | The reference CLI uses keys only and allocates no host runner-login store. Native sign-in there is a feature of the optional workbenches.dev service. |

`wb auth status` prints one line per runner per login place on this machine, then every key by provider and source, without values. Where Docker shares the local login, `wb auth signin <runner> --runtime docker` signs in locally; only a separate Docker login needs `--workbench <alias>` for its image.

A login can die after a run starts: a Claude Code refresh token expires or is revoked. Claude Code reports that on its first model call. The run then fails with exit 3 and the authentication code, and the dead login is signed out, so the next run stops in `needs_auth` instead of failing again. That run does not continue after a new sign-in; it must be started again.

A worker resolves auth inside the worker with exactly the local run policy. Each member's login place is their folder on that worker; `WORKBENCH_CREDENTIAL_ROOT` names it for local and Docker runs alike. Workers never save model keys: organization secrets arrive only as run environment. A worker forwards authentication events in its normal `events` messages and receives answers through `command` messages of kind `answer`. Only the link, `needs_code`, optional `user_code`, and the answer cross the connection for sign-in; no terminal, raw login output, or credential export crosses it.

OpenCode 2.2.3 or newer can use a Claude subscription through its Claude Agent provider on local and Docker. Claude Code must be installed in that runtime and signed in to the login place; it owns the login. `--auth native` selects native authentication, not a provider alias. The run still uses the manifest's exact model id. See the runner capability table in `docs/EXECUTION.md` for version and runtime limits.
