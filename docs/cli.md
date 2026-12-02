# CLI reference

| Command | What it does |
| --- | --- |
| `npx @losoft/taube surfaces` | Lists targets, launchers, and the last authentication check as JSON. |
| `npx @losoft/taube surfaces [TARGET] --models [--cwd DIR]` | Queries the selected adapter, or every adapter when TARGET is omitted, for model IDs you can pass to `dispatch --model`. |
| `npx @losoft/taube surfaces [TARGET] --models --efforts [--cwd DIR]` | Queries each model for its advertised effort IDs (experimental). |
| `npx @losoft/taube dispatch <target> [options]` | Sends an instruction from stdin, `--prompt`, or `--prompt-file` to a fresh target session. |
| `npx @losoft/taube records [--dispatcher ID \| --mine \| --all]` | Lists automatic selection records as JSON (experimental). |
| `npx @losoft/taube sessions [options]` | Lists the current dispatcher’s sessions as JSON, newest first. |
| `npx @losoft/taube sessions compact [ID] [options]` | Queues the harness’s advertised context compaction command on a live session. |
| `npx @losoft/taube sessions prune --older-than 30d [options]` | Previews eligible local sessions. Add `--apply` to remove their selection records, transcripts, and session metadata. |
| `npx @losoft/taube sessions resume ID --prompt TEXT` | Starts a new Taube run in the completed run’s native ACP conversation. See [Resume a native session](resume.md). |
| `npx @losoft/taube sessions continue ID` | Continues a failed run in its native ACP conversation. Accepts a Taube ID or `--request-id NAME`. See [Continue a failed run](resume.md#continue-a-failed-run). |
| `npx @losoft/taube sessions send [ID] [options]` | Queues a follow-up for a running dispatch selected by session ID or `--request-id NAME`. |
| `npx @losoft/taube sessions wait [IDs...] [options]` | Returns terminal session records. By default it waits for all selected dispatches. Use `--any` to return as soon as one finishes. |
| `npx @losoft/taube sessions turns [ID] [--watch] [options]` | Reads the ordered conversation by session ID or `--request-id NAME`. |
| `npx @losoft/taube sessions watch [options]` | Streams status and context window changes as newline-delimited JSON. |
| `npx @losoft/taube auth check <target>` | Checks the target CLI’s login status and saves the result. |
| `npx @losoft/taube --version` | Prints the package version. Short form: `-V`. |
| `npx @losoft/taube --help` | Shows usage. You can also use `-h`, `dispatch --help`, or `dispatch <target> --help`. |

If `taube` is on `PATH`, you can use it in place of `npx @losoft/taube`.

```sh
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

## Dispatch options

| Option | Default | What it sets |
| --- | --- | --- |
| `--prompt TEXT` | Read stdin to EOF | Send this argument as the full instruction. |
| `--prompt-file FILE` | Read stdin to EOF | Read the entire UTF-8 file as the instruction. Relative paths start in the calling shell’s directory, including when you set `--cwd`. Choose one input flag. |
| `--accept-edits` | Off | Ask Claude to use its advertised native `acceptEdits` mode and require confirmation before sending the prompt. Shell commands can still require approval. |
| `--detach` | Off | Return a JSON registration receipt and continue the dispatch in a local background worker. |
| `--request-id NAME` | Unset | Give this dispatch a caller-chosen handle in its dispatcher scope. Choose a new name for each job. |
| `--output FORMAT` | `text` | Stream the assistant’s text, or use `json` for one structured result on completion. |
| `--cwd DIR` | Current directory | Working directory for the adapter and the new session. Relative paths start from the current directory. |
| `--model ID` | Target session default | A model ID advertised by the target adapter. |
| `--effort LEVEL` | Target session default | An effort value advertised by the target adapter. |
| `--dispatcher ID` | Calling session identity, when available | Associate this dispatch with a caller so it can find its own work later. |

## Experimental automatic selection configuration

Automatic selection reads `config.json` in the Taube home. Its configuration and records can change incompatibly or be removed in any release without migration.

```json
{
  "auto": {
    "ladder": [
      { "id": "quick", "target": "codex", "model": "example-model", "effort": "low" },
      { "id": "deep", "target": "claude", "model": "another-model", "effort": null }
    ],
    "start": { "easy": "quick", "medium": "quick", "hard": "deep" },
    "adapters": {
      "profile": {
        "type": "openai-compatible",
        "baseUrl": "https://provider.example/v1",
        "model": "profile-model",
        "keyEnv": "PROFILE_API_KEY"
      }
    }
  }
}
```

List rungs from cheapest to most expensive. Give each a unique ID and use model and effort IDs advertised by its target. Use `null` for a model with no effort option. Each difficulty names its starting rung.

The profile adapter sends the complete brief from the command line, file or stdin, a profiling instruction, and the required answer schema to the provider’s `/chat/completions` endpoint. Set the bearer key in the environment variable named by `keyEnv`. Only the variable name belongs in the file.

## List automatic selection records

The experimental `taube records` command returns `{"records": [...]}` in order of creation, newest first. It includes every outcome in the selected scope. The default scope is the current dispatcher. Use `--mine` for the same scope. Use `--dispatcher ID` to select a dispatcher or `--all` to include all dispatchers.

The experimental `records.sqlite` database lives in the Taube home. The command and database can change incompatibly or be removed in any release without migration.

A record stores the session ID and dispatcher. It includes the profile and effective difficulty. It shows which rungs were eligible and why. It also stores the chosen rung, strategy and selection rule version. It includes the profile adapter type and model, plus the total duration and number of profile requests. The record also includes the outcome and measures.

Profile acceptance criteria can repeat parts of the brief. The database omits the original brief and response. If the database is missing, the command returns an empty list. When a session has ended, its unfinalized record shows `unknown`.

## List sessions

By default, `taube sessions` lists the work started by the calling conversation, across working directories. `--mine` makes that default explicit. Use `--dispatcher ID` to look up another dispatcher, or `--all` for all dispatches in the same Taube home. Each view accepts a status filter.

```sh
npx @losoft/taube sessions --status running
npx @losoft/taube sessions --dispatcher review-42 --status finished
npx @losoft/taube sessions --all
```

A session is `running` until the dispatch ends. The `finished` filter matches `completed`, `failed`, and `interrupted`. You can filter by each of those outcomes separately. Each record includes a Taube `id`, the target and dispatcher, working directory, timestamps, exit code, and the adapter's `acpSessionId` once available. After a hard process kill, the exit code and finish time can be unknown.

For a shell or host without a conversation ID, choose a dispatcher ID once and reuse it across calls. For example:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
printf '%s\n' 'Summarize the project.' | npx @losoft/taube dispatch grok
npx @losoft/taube sessions
```

Taube records the dispatcher when the dispatch starts. It uses, in order, an explicit `--dispatcher ID`, `TAUBE_DISPATCHER`, or a single host conversation ID from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`. A dispatched agent receives its own Taube session ID as `TAUBE_DISPATCHER`. Its default list therefore shows its direct children. A process ID helps Taube detect interrupted work. It cannot reliably identify a conversation across shells or restarts.

If the caller has no identifiable conversation, a dispatch records a null dispatcher. It remains visible with `--all`. In that situation, the default list asks for a dispatcher ID or `--all`.

Set `LOSOFT_TAUBE_HOME` to choose where Taube stores session metadata, authentication results, and turn history. Taube uses the first nonblank value of `LOSOFT_TAUBE_HOME` and the legacy alias `LOSOFT_TABE_HOME`, in that order. If both are unset or blank, it uses `~/.taube`. Relative paths resolve from the directory where you invoke Taube. To switch from the legacy spelling and keep using your existing history, set the new variable to the same directory.

New dispatches save their full prompts and visible assistant replies locally by default in `turns/<session-id>.ndjson` under that directory. These can contain source code or other private material. Session listings and status watches expose metadata. Turn history is read separately, for one session at a time. Dispatcher filters share the file permissions of the local OS account.

A session record uses `id` for the Taube ID accepted by the CLI. `acpSessionId` is the adapter’s own session ID once attached. A caller can supply `--request-id` as a dispatcher-scoped alias. For newer records, `dispatcherCwd` identifies where the caller ran Taube and `dispatcherProject` identifies its Git worktree root (or caller directory outside a Git worktree). `cwd` is the target workspace selected by `--cwd`. Older records can omit the caller fields.

## Coordinate parallel dispatches

Give each job a request ID before launching it. A name stays reserved while its session record exists, including after the job finishes. Named dispatches require a local session store with hard-link support. For example, an orchestrator can run the following dispatches in separate shell calls under the same dispatcher identity. In an ordinary shell, use a unique dispatcher ID for the batch:

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt-file implementation.md
taube dispatch codex --detach --request-id tests --prompt-file tests.md
taube sessions wait --request-id implementation --request-id tests --include-response --timeout-ms 300000
```

To process jobs as they finish, add `--any`:

```sh
taube sessions wait --any --request-id implementation --request-id tests
```

The first qualifying snapshot returns all selected terminal jobs in `sessions`, running Taube IDs in `pendingSessionIds`, and scoped request names awaiting registration in `pendingRequestIds`. For the next wait, pass only those pending selectors. A job that already finished will otherwise be returned again.

In a dispatcher scope, the wait can start before a named job registers. Use `--timeout-ms` to bound the time spent waiting for registration and completion. A wait by session UUID requires an existing session. The wait also returns jobs that finished before it started. Read each record’s `status` and `exitCode` for the outcome. Add `--include-response` to receive the last turn’s answer as `response` on each record. Interrupted turns may contain partial text. An empty recorded reply is `""`. A session without a recorded turn returns `null`. Use `sessions turns` for the complete conversation. A detached dispatch prints one JSON receipt with `status: "registered"`, `sessionId`, `requestId`, `target`, and `dispatcher` after the session is registered. Inspect its outcome with `sessions wait` and its replies with `sessions turns`. A foreground dispatch writes the answer to its stdout. To send a follow-up to the running implementation job, use `taube sessions send --request-id implementation --prompt 'Include the migration check.'`.

Use `--include-result` with either wait mode for a single `result` object containing `text` and `source`. A `final` source identifies the final assistant message. A `transcript` source contains the latest completed turn’s streamed response and can include progress messages. Failed or interrupted sessions, missing journals, and unfinished turns return `result: null`.

Use `--include-final-response` with either wait mode to receive `finalResponse` separately. It contains the final assistant text of the latest successfully completed turn when the adapter supplies a final-answer marker or identifiable assistant messages. Older journals, incomplete turns and adapters without usable message boundaries return `null`. Combine it with `--include-response` when you need both the full streamed reply and the final message. `sessions turns` retains the full conversation.

The dispatch JSON reports `selection.requested` for the caller’s model and effort and `selection.confirmed` for the values the adapter reported. A null value means the corresponding setting was omitted or unreported. This identifies the adapter’s selection, which can be a model alias.

## Compact the context of a running session

```sh
taube sessions compact --dispatcher review --request-id implementation
```

Use this when a long conversation needs room for another turn. The running harness must advertise the `compact` command for this session. Taube queues it on the existing session and lets the active turn finish first. A queue receipt confirms acceptance. Read the recorded turn and the next reported `contextWindow` to see the outcome. The local turn history stays available.

## Prune old local sessions

```sh
taube sessions prune --dispatcher review --older-than 30d
taube sessions prune --dispatcher review --older-than 30d --apply
```

The first command previews the finished sessions eligible for removal. With `--apply`, Taube deletes each automatic selection record before removing that session’s transcript and metadata. If the record delete fails, Taube reports the session and leaves both files in place. If a file delete fails, run prune again to remove the remaining files. Preview leaves the database alone. The default scope is the caller’s dispatcher. Use `--all` to include other dispatchers. Age is measured from the recorded finish time. Sessions still running or without a reliable finish time are skipped. The working directories shown in Flugbuch are outside the scope of pruning.

## Watch sessions

`taube sessions watch` keeps a single command open. By default it watches your own dispatches. It first prints one JSON line with `type: "snapshot"` and the matching `sessions` array. After the snapshot, each `type: "status"` line contains one new or updated session in `session`. A change in status or context window triggers an update. After records are pruned, the watch sends a replacement snapshot. Listing, watching and waiting need only read access. When the observer cannot verify a worker’s process identity, it preserves the recorded state.

Session records from `list`, `watch`, and `wait` include `contextWindow` once an adapter reports valid ACP context usage. The `used` and `size` fields give the current usage and total capacity in tokens. Finished records keep the last reported values.

```sh
taube sessions watch                            # Stream your dispatches
taube sessions watch --once --status finished   # Wait for the next terminal outcome
taube sessions watch --id "$session_id" --once  # Wait for one known Taube session
taube sessions watch --request-id tests --once  # Select a registered job by name
```

With `--once`, the command waits silently, prints one matching status event, and exits. With `--id`, a session that already finished returns its outcome immediately. Use the Taube `id` from `sessions`. The usual `--dispatcher ID`, `--all`, and `--status` filters also apply. Read `session.status` and `session.exitCode` for the dispatch outcome. The watch command’s own exit code reports whether it delivered the event successfully.

A shell tool that returns output only when a command exits can use `--once`. A tool that consumes streaming stdout can use the continuous form. The watcher reports the latest observed state, so a short dispatch may first appear as finished. Stop a continuous watch with Ctrl-C.

## Inspect a conversation

```sh
taube sessions turns "$session_id" --mine
taube sessions turns "$session_id" --watch --all
taube sessions turns --request-id implementation --watch
```

By default, the command returns one JSON object. Named lookups use the current dispatcher. When a name is ambiguous under `--all`, select one dispatcher with `--dispatcher ID`. With `--watch`, Taube emits one JSON snapshot per line as the conversation changes and exits after the final snapshot. Each started turn has a number, status, timestamps, its original prompt and the visible assistant response. Follow-ups accepted by `sessions send` get their own turn when the adapter receives them. A session from before recording was introduced reports `available: false`.

## Send a follow-up

Use the Taube `id` from `taube sessions --status running`. The current dispatcher is the default scope. Use `--dispatcher ID` or `--all` for another scope.

```sh
taube sessions send "$session_id" --prompt 'Also check the migration tests.'
taube sessions send "$session_id" --prompt-file ./review-notes.txt
```

With no input flag, `sessions send` reads stdin. It returns a JSON receipt with `sessionId`, `messageId`, and `status: "queued"` after a current runner accepts the message. Use `sessions turns --request-id NAME --watch` to follow that ID in `messages`. The status is `queued` before transmission, `delivered` with its `turnNumber` once sent to the adapter, or `discarded` if the runner ends first. If the worker dies during transmission and cannot record the outcome, the message reports `unknown`. A delivered turn carries the same `messageId`. Older running Taube receivers can accept a follow-up but omit `messageId` from the receipt. Read the turn's own status to check whether the adapter completed it. The target receives it on the **same ACP session** when the current turn finishes. Follow-ups run in the order Taube accepts them. A foreground `dispatch` streams the replies in order, separated by a newline. In JSON mode, its `text` field contains the combined replies.

The queue lives in the dispatch process and accepts up to 16 waiting messages of up to 1 MiB of UTF-8 text each. Local senders connect to the dispatch over loopback using a temporary private endpoint file in the Taube home. Taube keeps message text out of that file. Environments that block local connections can still run one-shot dispatches. A failed or interrupted turn ends the dispatch and discards any waiting messages. Use `sessions watch --once --id` with the Taube ID to check the final outcome. A finished dispatch is closed to further messages.

## Targets and launchers

| Target ID | Agent | ACP launcher | Launcher profile | Effort option |
| --- | --- | --- | --- | --- |
| `codex` | Codex | `codex-acp` | `codex` | `reasoning_effort` |
| `claude` | Claude Code | `claude-agent-acp` | `claude` | `effort` |
| `grok` | Grok Build | `grok agent stdio` | `grok-build` | `reasoning_effort` |

If the Codex or Claude launcher is unavailable, Taube runs a pinned npm adapter through `npx`. Grok Build needs `grok` on `PATH`. An explicit local launcher takes precedence over both.

For the effective launch method and native mode IDs, see [Surface discovery](discovery-notes.md). Each `surfaces` entry includes the target ID, launcher profile, and built-in launcher command. `launcher.onPath` reports whether that executable is on `PATH`. `effortOption` names the adapter setting. Taube checks model IDs and effort values against the options the adapter advertises for the session. A confirmed model such as `opus` identifies the selected adapter option. When Claude supplies a single concrete model ID in the completed turn’s structured ACP usage metadata, `reportedModel` records it separately. The foreground JSON and session record expose the last completed turn’s value, and `sessions turns` retains each turn’s value. Other adapters, older records and ambiguous model attribution omit this optional field.

To see which models each target advertises for a workspace, run:

```sh
npx @losoft/taube surfaces --models --cwd "$PWD"
```

With `--models`, Taube starts each adapter and opens an ACP session to read its model options. It sends no prompt and creates no Taube dispatch record. Each adapter has up to 15 seconds to report its models. The working directory and launcher overrides follow the same rules as `dispatch`. Copy an ID from the target’s `modelIds` array into `dispatch <target> --model ID`. An empty array means the adapter advertised an empty list. A `null` value comes with a `modelError` explaining why the list is unavailable. The other targets still return their results.

**Experimental** `--efforts` requires `--models`. Each target has up to 60 seconds for the whole probe. Its `efforts` object maps each model ID to its advertised effort IDs. An empty list means the model has no effort choices. A failed query gives that model a value of `null` and adds an `effortError` to the target.

The command refreshes the selected targets’ effort inventories in the Taube home. An inventory can be reused for 24 hours for the same target, launcher command, arguments and effective `CODEX_PATH`. Worktree launcher overrides always require a fresh probe and are never cached. A failed probe clears every cached inventory for that target. This experimental feature can change incompatibly or be removed in any release without migrating configuration or records.

## Authentication and permissions

`taube surfaces` reads the last known `authenticated` value and its UTC timestamp, `checkedAt`. A new target starts with `authenticated: false` and `checkedAt: null`, meaning it still needs a check. To refresh one target explicitly, run:

```sh
npx @losoft/taube auth check codex
```

The check queries the local target CLI and prints `target`, `authenticated`, and `checkedAt` as JSON. It exits with 0 for a confirmed login and 1 for a confirmed logout. An inconclusive check, such as a missing executable or unavailable service, exits with 1 and reports the reason on stderr. Some Grok Build versions cannot confirm login through their usage command. A successful Grok dispatch then supplies the first confirmation. The previous result remains available in `surfaces`.

A successful dispatch also records `authenticated: true` and refreshes the timestamp. If the adapter explicitly requests authentication, Taube records `false`. Other dispatch failures preserve the previous result. To sign in, use the target CLI.

For Codex, `CODEX_PATH` selects the `codex` executable. If `CODEX_PATH` is unset, Taube looks for `codex` on `PATH`.

Taube declines interactive permission requests and fails the dispatch. For a tool permission failure, foreground JSON and the saved record include `failure.code: "permission_required"` and the available tool action or kind. A detached worker exposes the same fields through `sessions wait`. For an authorized Claude editing task, pass `--accept-edits` to request the adapter’s native mode. A missing or unconfirmed mode stops the dispatch before the prompt. The target controls permissions for its built-in tools. The calling host's Auto mode does not apply to the target. The calling host still controls access to the provider and local session files. Taube supplies no ACP file or terminal operations.

## Local launcher override

Taube reads `.acpxrc.json` directly in the working directory set by `--cwd`. It uses `agents[profile].argv` to set the launcher for the selected target. The first array item is the executable. The remaining items are arguments. Taube starts the executable directly, with no shell expansion.

```json
{
  "agents": {
    "grok-build": {
      "argv": ["/path/to/grok", "agent", "stdio"]
    }
  }
}
```

Taube accepts only the `argv` key in the selected launcher profile. Taube uses this file only for local launcher configuration. Global acpx configuration and acpx permission policies have no effect. On Windows, use a native executable or an interpreter as the override command. Run Taube in a directory you trust because its local configuration can run an executable.

## Output and exit status

Taube sends the prompt as one ACP text block in `session/prompt`. For example, `taube dispatch claude --prompt-file task.md` and `taube dispatch claude < task.md` both send the full file contents. Taube preserves line breaks and sends text only. `--prompt` accepts a short instruction directly. By default, Taube streams the target’s answer to stdout and sends diagnostics to stderr. A calling agent receives stdout through its shell tool, which determines when the agent sees the output.

```sh
taube dispatch claude --prompt 'List the changed files.' --output json
```

With `--output json`, stdout contains one JSON object when the dispatch ends. It includes `target`, `sessionId` (the Taube ID), `acpSessionId`, `status`, `exitCode`, `text`, `error`, `requestId`, and `selection`. Unnamed dispatches omit `requestId`. Read `text` for the assistant’s answer in its original format. A failed or interrupted dispatch can include partial text. IDs are null until assigned, and `error` is null on success. A CLI usage error, such as an unknown target or output format, is reported on stderr before a dispatch starts.

Some adapters put provider errors in the answer and report a complete turn.

| Status | Meaning |
| --- | --- |
| `0` | The command succeeded. For `dispatch`, the adapter reported `end_turn`. |
| `1` | Taube rejected the request or the adapter stopped early, for example at the token limit. |
| `130` | The adapter cancelled the turn or the process received `SIGINT`. |
| Other nonzero status | An adapter exited with an error or the process received another signal. Taube reports signal exits as `128` plus the signal number. |

If Taube reports an empty instruction, send a non-empty brief on stdin. If the adapter rejects a model or effort value, select a value it advertises. If a launcher fails to start, check `PATH` and the local launcher override. For a missing Codex or Claude adapter, also check that `npx` is available.

[Taube README](../README.md) · [Installation](installation.md) · [Development](development.md)
