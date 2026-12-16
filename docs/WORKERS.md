# Assigned eval operations

A `run.start` may contain the optional `eval` field below. Every other required `run.start` field is unchanged. `workspace` must be null or absent for an eval operation. `hello`, including its protocol number and `wb_version`, is unchanged. Older workers ignore `eval` and would run the task as an ordinary session. The server must select a worker version that implements this field before sending it.

The server owns scheduling, prompts, check order, grading meaning and subsequent operations. A worker executes one assignment only. It never discovers cases, resolves setups, schedules another operation or interprets a judge's answer.

## Assignment

```typescript
type Start =
    | { kind: 'empty' }
    | { kind: 'archive'; url: string }
    | { kind: 'repository'; url: string; ref: string; credential: string | null };

type Eval =
    | { kind: 'agent'; start: Start }
    | {
          kind: 'scripts';
          work: string;
          hidden: string;
          checks: {
              run: string;
              id?: string;
              optional?: boolean;
              timeout?: number;
          }[];
      }
    | { kind: 'judge'; start: Start; work: string; hidden: string };
```

Objects in this field are closed: unknown keys, unknown kinds and malformed values are rejected with a field-specific reason before downloading the package or any input. Agent assignments cannot carry `work`, `hidden` or `checks`. Judge assignments cannot carry `checks`. A repository credential is required as a string or null and is held in memory for one read-only fetch, never in a remote or runner environment. Ref options and credential-bearing URLs are refused.

Check ids use the same lowercase slug syntax as local checks and must be unique. `optional` defaults to false. `timeout` is a positive finite number of minutes, defaulting to `max_minutes`, per command. Omitting `id` selects the local `RESULT` reporting contract. `checkIndex` indexes the supplied checks in their supplied order; the server supplies only script checks, so the script grade's `judge` array is empty.

`task` is the complete prompt for an agent or judge. The agent's `max_minutes` starts immediately before its first prompt, excluding preparation and native session startup, and includes truncation recovery in that same session. A timed-out agent is stopped before its finished files are captured. A worker judge uses the assignment's `max_minutes` for its disposable session, rather than the local host's default 30 minutes. Script checks have individual deadlines and use the same command supervisor and verdict semantics as local grading.

## Files and access

Every starting archive, finished-work archive and returned `work.tar.gz` is the streaming gzipped POSIX tar format described in [EVALS.md](../EVALS.md#keeping-finished-work): `work/` and `output/` on the wire, restored locally as `workspace/` and `output/`. Hidden archives instead contain `case/`, `shared/`, `reply` and `output/`. They use the same path, entry-type, link, duplicate and size checks. Archives are downloaded to owner-only files, without buffering the response in memory, and every assignment gets fresh downloads.

Archive downloads allow the configured API origin, including HTTP for a development API, or any HTTPS host in a URL assigned by that authenticated API. The worker treats an assigned HTTPS URL as the API's signed download capability; it does not independently verify a storage provider's signature. It forwards no API, run or repository credential, rejects URL userinfo and fragments, and follows no redirects. Each archive transfer and restoration has a separate 15-minute safety limit, outside the prompt deadline. Repository fetches allow only the configured API origin and `https://github.com`, also without redirects. No other repository host is allowed.

Repository starting files are read from raw Git blobs, using the local eval tree reader. Checkout filters and attributes cannot rewrite them. The fetch credential, fetched objects and fetch metadata are removed before the native session. The agent gets a fresh single-commit repository with no remote or reflog. A repository agent receives no `GH_*` or `GITHUB_*` variable and no `gh` sign-in, including when those variables were supplied in `env`. The package's selected runner still receives its normal route credentials and the starting member's compatible sign-in, with the same connection precedence and image-pull handling as ordinary assignments.

Scripts use a disposable finished-work copy with the local grader's `CASE`, `SHARED`, `REPLY`, `OUTPUT`, `RESULT`, `HOME` and `TMPDIR`. They start no native runner session. Judges use the same baseline and intent-to-add index as local judging, so changed, deleted, new and renamed files appear in the diff while ignored files stay available on disk. Judge permissions are allowed once in Docker and rejected on local; questions are rejected. Agent permissions and questions are always rejected.

Agent sessions retain exactly the ordinary assignment's `HOME` and XDG variables. Local judges also retain these variables, including the member home required for the macOS keychain. Container judges may use a temporary `HOME`, but neither placement replaces variables set by the runner's credential contract, including mounted data and database locations. Both session kinds receive a disposable temporary directory. Script checks keep their isolated home because they start no runner.

Inputs, working files, hidden files, temporary home and temporary directories are removed before upload. Container cleanup is part of execution cleanup. Ordinary member sign-ins are not deleted. Local execution has the same lack of filesystem isolation as a local eval; temporary copies are not an operating-system security boundary.

## Returned files

The ordinary outcome upload implementation returns these files:

| Operation | Files |
| --- | --- |
| Agent | `work.tar.gz`, `records.ndjson`, `part.json` |
| Scripts | `scripts.json`, `part.json` |
| Judge | `records.ndjson`, any admitted files under `evidence/`, `part.json` |

`scripts.json` is an `EvalScriptGrade`, including ungraded infrastructure problems such as exit 125 (the check could not grade, regardless of `RESULT`), exit 127, a timeout or malformed `RESULT`. `records.ndjson` contains every captured `RunnerToolRecord`, one JSON object per line. Events and records redact the values of `run.start.env`, the run token, the image-pull password, the repository fetch credential and recognizable credential patterns, not ordinary inherited environment values. Judge evidence uses the local 20-file and 20-MiB admission policy. No usage summary, transcript, judge reply or agent reply is uploaded again; those already travel as normalized events.

```typescript
interface Part {
    did_work: boolean;
    ended: 'completed' | 'timeout' | 'failed' | 'cancelled' | null;
    broken: string | null;
    omitted: string[];
    refused_permissions: string[];
    agent_ms: number;
    runner_version: string | null;
    notes: string[];
}
```

`did_work` records native activity before ending, not success. `ended` records how the native session ended, or null when none started, including script assignments. A timeout still returns valid finished work for grading. `broken` is a redacted execution or infrastructure reason, or null; script verdicts and script grading problems remain in `scripts.json`. `omitted` lists archived paths left out of finished work. `refused_permissions` contains distinct refused action names. `agent_ms` is native agent prompt time, judge session time, or zero for scripts. `runner_version` is the native version, or null when no runner started or its version could not be read. `notes` records dropped or unavailable judge evidence. Startup or transfer failures may return only diagnostic files, never invented work.

## Lifetime

Each operation runs in a detached process, using a private input pipe for its assignment and holding its upload token in memory. It survives daemon restarts, including while running and while uploading, without re-executing or re-uploading through the new daemon. Its non-secret journal supplies normal replay cursors and one terminal event. Cancellation is available throughout execution and upload. Uploads retain the ordinary bounded retry and idempotent completion behavior.

Finished operation files are removed as soon as upload is confirmed or given up, even when upload fails. They do not become resumable sessions and are not kept for seven days. A crashed execution is not retried: the worker stops its process groups and scoped containers, removes its working files and records one failure, repairing an incomplete final journal entry if necessary. Only non-secret observation records remain for event replay. Ordinary assignments without `eval` still use the existing detached-session, outcome, continuation and retention path.

Persisted process records carry a process-lifetime fingerprint and recording time. Records from before the current boot, legacy bare command PIDs and records whose live identity no longer matches are never signalled. An execution also has to retain its `__worker-part` command before its PID can keep a slot active or be stopped. Unverifiable records end as failed rather than claiming ownership of another program.
