# CLI reference

Taube starts target adapters directly and talks to them over the Agent Client Protocol (ACP).
A new dispatch opens a fresh target session. A follow-up can continue an existing conversation.

| Command | What it does |
| --- | --- |
| `npx @losoft/taube surfaces` | Lists detected adapters, private installs, configured targets and legacy aliases with their availability, launchers and last authentication check. |
| `taube surfaces --full` | Adds the registry entry for each target that has one. |
| `taube surfaces --registry` | Prints stable registry metadata. |
| `taube registry add ID [--argv CMD [ARGS...]]` | Pins a catalog entry or defines a local adapter. `taube adapters add` is an alias. |
| `taube registry remove ID` | Removes an entry from the user overlay. |
| `taube install --update [TARGET]` | Checks and updates one installed adapter or all installed adapters. |
| `taube install TARGET npx\|binary` | Installs one explicitly selected registry distribution under the Taube home. |
| `npx @losoft/taube surfaces --caller` | Prints the caller detected in the current environment. Reads no session or authentication data and starts no adapter. |
| `npx @losoft/taube surfaces [TARGET] --models [--cwd DIR] [--full]` | Queries the selected adapter, or all local targets when TARGET is omitted, for model IDs you can pass to `dispatch --model`. |
| `npx @losoft/taube dispatch <target> [options]` | Sends an instruction from stdin, `--prompt`, or `--prompt-file` to a fresh target session. |
| `npx @losoft/taube dispatch --session ID --prompt TEXT` | Sends a follow-up to an existing conversation by Taube ID. |
| `npx @losoft/taube dispatch [<target>] --alias NAME --prompt TEXT` | Finds or starts a conversation by alias in the calling conversation and project. |
| `npx @losoft/taube sessions [list] [options]` | Lists sessions as JSON, newest first. Defaults to the current dispatcher and supports [caller scope](#read-sessions-by-caller). |
| `npx @losoft/taube sessions compact [ID] [options]` | Queues the harness’s advertised context compaction command on a live session. |
| `taube sessions permissions ID` | Lists pending permission requests for a live dispatch in caller mode. |
| `taube sessions permission ID REQUEST_ID` | Accepts one decision with `--option OPTION_ID` or `--cancel`. |
| `npx @losoft/taube sessions prune --older-than 30d [options]` | Previews eligible local session records and transcripts. Add `--apply` to remove them. |
| `npx @losoft/taube sessions resume ID --prompt TEXT` | Starts a new Taube run in the completed run’s native ACP conversation. See [Resume a native session](resume.md). |
| `npx @losoft/taube sessions continue ID` | Continues a failed or interrupted run in its native ACP conversation. Accepts a Taube ID or `--request-id NAME`. See [Continue a failed or interrupted run](resume.md#continue-a-failed-or-interrupted-run). |
| `npx @losoft/taube sessions send [ID] [options]` | Queues a follow-up for a running dispatch selected by session ID, `--request-id NAME`, or `--alias NAME`. With `--interrupt`, it cancels the running turn and runs the message next in the same run. |
| `npx @losoft/taube sessions stop (ID \| --request-id NAME \| --alias NAME) [options]` | Requests graceful cancellation of a running dispatch. |
| `npx @losoft/taube sessions wait [IDs...] [options]` | Returns terminal session records. By default it waits for all selected dispatches. Use `--any` to return as soon as one finishes. |
| `npx @losoft/taube sessions turns [ID] [--watch [--deltas]] [options]` | Reads the ordered conversation by session ID, `--request-id NAME`, or `--alias NAME`. |
| `npx @losoft/taube sessions watch [options]` | Streams session changes as newline-delimited JSON by default. |
| `taube config get [KEY]`, `set KEY VALUE`, `unset KEY`, `add KEY VALUE`, `remove KEY VALUE` | Reads or changes `config.json` in the Taube home. See [Configure dispatch defaults](#configure-dispatch-defaults). |
| `taube config list [--effective [--target ID]]` | Prints the file, or the values and sources a dispatch to that target would use. |
| `taube hosts [--json]` | Lists the local host and configured SSH hosts with reachability, load and free slots. See [Remote hosts](#remote-hosts). |
| `taube hosts connect NAME [--persist DURATION\|forever]`, `taube hosts disconnect NAME [--force]` | Opens or closes a reusable SSH connection to a configured host, asking in the terminal for a key passphrase, password or host key. See [Remote hosts](#remote-hosts). |
| `taube host-info [--json]` | Prints this machine's host protocol version and status. Taube runs it on a remote host over SSH. |
| `npx @losoft/taube auth check <target>` | Checks a target’s login status over ACP and saves the result. |
| `npx @losoft/taube --version` | Prints the package version. Short form: `-V`. |
| `npx @losoft/taube --print-home` | Prints the absolute Taube home path on one line. |
| `npx @losoft/taube --help` | Shows the full CLI reference, as do `taube -h` and `taube sessions --help`. Use `taube sessions <subcommand> --help` or `-h` for one command’s usage and flags, for example `taube sessions wait -h`. |

Starting in 0.4.0, use `--full` if you read `targets[].registry`. The default output includes `name` and, for registry targets, `registryId`.

If `taube` is on `PATH`, use `command -v taube` and `taube --version` to identify it. Check `taube --help` for the command and flags you need. A development symlink can have features from a different release. The 0.1.8 release added `sessions wait --any --include-result`. The 0.1.11 release added `sessions continue`. If your local CLI lacks a feature, check `npx --yes @losoft/taube@latest --help` before using that invocation.

Run this example from a coding agent that Taube detects. In a standalone terminal, [supply a caller identity](#identify-the-calling-conversation).

```sh
npx --yes @losoft/taube dispatch codex --cwd "$PWD" <<'BRIEF'
Review the recent changes for bugs. Return findings with file names and line numbers. Leave the files unchanged.
BRIEF
```

## Configure dispatch defaults

Taube reads `$LOSOFT_TAUBE_HOME/config.json`, which defaults to `~/.taube/config.json`. For example:

```json
{
  "defaults": {
    "permissionMode": "caller",
    "allow": ["read"],
    "output": "json",
    "targets": {
      "claude": {"mode": "auto", "model": "latest", "effort": "high", "allow": ["edit"]}
    }
  }
}
```

A CLI flag wins over a target override, then a global default, then the built-in value. Target lookup tries the typed ID, target ID and registry ID in order. Set `permissionMode` (`deny` or `caller`), `allow` and `output` (`text` or `json`) globally or per target. The built-ins are `deny`, an empty allowance list and `text`. Allowances merge in global, target, CLI order with exact duplicates removed. Set `model`, `effort` and `mode` per target. Group member `model=` and `effort=` count as CLI flags. A group with caller permissions, write allowances or a requested mode needs `--worktree` or `--shared-cwd`.

`latest` uses the adapter's current model ID in the dispatch directory. Discovery exposes it as `currentModelId`. `--mode ID` requests an advertised session mode independently of Taube's permission policy. An unavailable mode records a warning and keeps the adapter default. `--accept-edits` strictly requires the advertised and confirmed `acceptEdits` mode. Choose one mode flag. Records include `sessionMode.requested` and `sessionMode.applied`, with `null` for unknown values.

Set `interruptNote` (`true` or `false`) globally or per target. With the built-in `true`, the message of a successful [interrupt](#interrupt-the-running-turn) starts with `The previous step was interrupted. Check the current state before continuing.` and a blank line. A new dispatch resolves the value and stores it on its run. Config edits do not change a running dispatch.

Follow-ups inherit the source run's permissions, allowances, selection, requested mode and `interruptNote`. `--allow` on a follow-up that starts a new run replaces the inherited allowances instead of adding to them. A follow-up queued on a running session cannot change its allowances or permission mode. A resumed run requests the mode again. Existing explicit permission overrides still apply. Follow-up output uses the CLI flag, then global `defaults.output`, then `text`.

```sh
taube config get
taube config get defaults.targets.claude
taube config set defaults.allow read,search
taube config add defaults.allow edit
taube config remove defaults.allow search
taube config set defaults.targets.claude '{"model":"latest","effort":"high"}'
taube config unset defaults.targets.claude.effort
taube config set defaults.interruptNote false
taube config list --effective --target claude --output json
```

Each config command accepts `--output text|json`. Paths start at the file root. Bare `get` and `list` print the whole file. A missing file reads as an empty object. A missing key on `get` exits 1. Mutations validate before replacing the file under a lock, preserving unrelated keys. You can also set queue limits. The `agents` block is read-only through this command. JSON reads and mutations return `{key,value}`, with a null key for the whole file. Validation errors include `error.code`, `error.path` and `error.message`.

Effective inspection reports `target`, `values` and `sources`. It keeps `latest` unresolved and starts no adapter. Dispatch JSON, detached receipts and group participants include the same structure as `dispatchDefaults`, with explicit flags marked `cli`.

## Limit concurrent sessions

Set positive integers in the Taube home's `config.json`:

```json
{"maxSessions":8,"maxSessionsPerTarget":{"claude":4},"queueTimeoutMs":600000}
```

Omit a limit for unlimited capacity. Per-target limits match the typed ID, target ID or registry ID. Dispatch, resume and continue accept `--queue-timeout-ms MS` to override the configured timeout. Without a timeout a queued session waits indefinitely. A timeout sets failure code `queue_timeout` and exit code 1.

Each limited dispatch registers a queued session. Detached registration returns `status: "registered"` and `queue: {"position":1,"pool":"local"}`. Position is a one-based snapshot. Taube starts sessions in ticket order among targets with available capacity. Foreground dispatch prints a notice to stderr if it has to wait. `startedAt` records registration, `queuedAt` records entry into the queue and `runStartedAt` records admission. `timing.slotWaitMs` measures the wait for capacity.

List queued sessions with `taube sessions list --status queued`. Wait and watch follow them through startup. Stop interrupts a queued session before the adapter starts. Send and compact require a running adapter. A queued message waits for delivery on that adapter and consumes no extra slot.

Taube counts running sessions started before a limit was set. Older versions can start additional adapters without checking limits. A legacy session with unknown ownership is excluded from capacity. If a crashed runner left a startup marker, or its adapter is in another PID namespace, verify the adapter has stopped and use `taube sessions stop ID --force` to release the retained capacity. Prune keeps a terminal session and its lease files while it holds a slot.

## Send a prompt to an existing conversation

Use a Taube ID from a dispatch receipt or the sessions list, or use a named
alias.

```sh
taube dispatch codex --alias review --prompt "Check the change."
taube dispatch --alias review --prompt "Check the test results."
taube dispatch --session "$session_id" --prompt "Summarize what changed."
```

An alias belongs to the calling harness, its conversation ID, and the project
root recorded at invocation. Outside Git, Taube uses the invocation directory.
Supply a target when the alias is new. Choose either `--alias` or `--session`.
For a follow-up, Taube keeps the target and working directory of the existing
conversation and uses its latest linked run. Use `--cwd`, `--model`,
`--effort`, and `--accept-edits` only when starting a new conversation.
`--permission-mode` overrides the inherited mode when a follow-up starts a new run.

For a finished run, `taube dispatch --session ID --detach --request-id NAME`
loads the ACP conversation in a background worker. Its registration receipt
contains the new `sessionId` and the source run's `resumedFromSessionId`.
Collect the result with `taube sessions wait --request-id NAME --include-result`.
You can also give a foreground follow-up a request ID. For alias follow-ups,
use `dispatch --alias NAME --detach` and collect several with
`sessions wait --alias A --alias B --include-result`. An alias already names
the conversation and cannot be combined with `--request-id` on dispatch.

A running adapter returns a queued message receipt with `status: "queued"`, even with
`--detach`. A queued message has no run record, so omit `--request-id` and use
`taube sessions wait ID` to collect the run. Check message delivery with
`sessions turns`. If the queue receipt is lost and delivery is unknown, Taube
reports the error and stops the attempt.

Use `--alias NAME` with `sessions turns`, `wait`, `stop`, `send`, or
`watch` to select the latest linked run. The same caller and project rules
apply as for dispatch. An explicit `--dispatcher ID` must match the alias's
dispatcher. Wait resolves existing aliases immediately and accepts repeated
`--alias` flags. If a request ID is missing and its name matches an alias in
scope, Taube exits with a hint to use `--alias`.

## Dispatch options

| Option | Default | What it sets |
| --- | --- | --- |
| `--prompt TEXT` | Read stdin to EOF | Send this argument as the full instruction. |
| `--prompt-file FILE` | Read stdin to EOF | Read the entire UTF-8 file as the instruction. Relative paths start in the calling shell’s directory, including when you set `--cwd`. Choose one input flag. |
| `--allow KIND` or `--allow execute:GLOB` | Recorded allowances for follow-ups, otherwise the [configured](#configure-dispatch-defaults) allowances | Repeat to grant multiple allowances on dispatch, resume or continue. On a new dispatch they add to the configured allowances. On a follow-up that starts a new run they replace the inherited list. A follow-up queued on a running session keeps its allowances; a different list fails. |
| `--permission-mode deny\|caller` | Recorded mode for follow-ups, otherwise the configured mode or `deny` | Choose who answers ACP permission requests for the new run. Also available on `sessions resume` and `sessions continue`. |
| `--accept-edits` | Off | Ask the adapter to use its advertised native `acceptEdits` mode and require confirmation before sending the prompt. Shell commands can still require approval. |
| `--detach` | Off | Return a JSON registration receipt and continue the dispatch in a local background worker. |
| `--request-id NAME` | Unset | Give this dispatch a caller-chosen handle in its dispatcher scope. Choose a new name for each job. |
| `--output FORMAT` | Configured output or `text` | Stream the assistant’s text, or use `json` for one structured result on completion. |
| `--cwd DIR` | Current directory | Working directory for the adapter and the new session. Relative paths start from the current directory. |
| `--model ID` | Configured target model, otherwise the target session default | A model ID advertised by the target adapter. |
| `--effort LEVEL` | Configured target effort, otherwise the target session default | A value from the adapter’s `thought_level` setting. Taube also recognizes the uncategorized legacy IDs `reasoning_effort` and `effort`. |
| `--dispatcher ID` | Dispatcher from the environment, when available | Group dispatches and scope request IDs and session lookups. |
| `--mode ID` | Configured target mode, otherwise the adapter default | Request an advertised session mode. Choose `--mode` or `--accept-edits`. |
| `--result-file PATH` | Unset | Save the latest turn’s answer to PATH. See [Wait and collect results](#wait-and-collect-results). |
| `--worktree [NAME]` | Off | Run the new conversation in its own Git worktree. See [Dispatch in a git worktree](#dispatch-in-a-git-worktree). |
| `--host NAME\|auto` | Local | Run on a configured SSH host, or let Taube pick one with `auto`. See [Remote hosts](#remote-hosts). |
| `--host-label LABEL`, `--host-wait-ms MS` | No label, `0` | With `--host auto`, require a host label (repeatable) or wait for a free slot. |
| `--repo URL --ref REF` | Unset | Fetch a committed ref into a fresh worktree on the receiving host. Use it in place of `--cwd` and `--worktree`. |
| `--caller-harness NAME --caller-session-id ID` | Automatic detection | Supply the calling harness and its conversation ID together after `caller_required` or `caller_ambiguous`. Also available on `sessions resume` and `sessions continue`. |

### Dispatch in a git worktree

Pass `--worktree [NAME]` on a new dispatch to create `.worktrees/NAME` in the main checkout on branch `taube/NAME`. The start commit defaults to the current checkout’s HEAD. Use `--worktree-base REF` to choose another commit. The agent starts in the same relative subdirectory as `--cwd`. Taube resolves the adapter configuration in the original directory. Uncommitted changes stay there. Taube adds `/.worktrees/` to the local Git exclude file if needed.

If Git fails to add the worktree, Taube removes the branch it created so you can retry with the same name. It keeps the branch if it has moved from the start commit or is checked out.

Use letters, digits, dots, underscores or hyphens for the name. Start with a letter or digit, use at most 129 characters, and avoid `..`, a trailing dot or a `.lock` suffix. The default is the request ID, or `run-` plus the first eight characters of the session ID. Request IDs from different dispatchers can collide in the same repository. Choose an explicit name in that case.

The detached receipt, foreground JSON result, session record and wait entry include the path, branch, starting commit (`base`), requested ref or original branch (`baseRef`), `dirtyAtStart`, and the creating session’s `rootSessionId`. Follow-ups reuse the worktree and start their own sample sequence. The receipt starts with `changes: null`. At each turn end and at session end Taube measures changed files, lines added and removed, commits since the base, uncommitted entries, merge status and whether the worktree exists. Each Git call has a 10-second timeout. On error the record retains the previous counts and adds `changesError`. Watch emits one ordered status event per sample, including before a replacement snapshot. Status filters apply to each sample.

The Claude permission pane refuses shell grants outside the caller’s directory. This also applies to worktree shell requests in caller permission mode.

## List sessions

By default, `taube sessions` lists the current dispatcher’s work across working directories. Two conversations that use the same dispatcher see the same list. `--mine` makes that default explicit. Use `--dispatcher ID` to look up another dispatcher, or `--all` for all dispatches in the same Taube home. Each view accepts a status filter.

```sh
npx @losoft/taube sessions --status running
npx @losoft/taube sessions --dispatcher review-42 --status finished
npx @losoft/taube sessions --all
```

A limited dispatch begins as a queued session. Once admitted, the session is `running` until the dispatch ends. The `finished` filter matches `completed`, `failed`, and `interrupted`. You can filter by each of those outcomes separately. Each record includes a Taube `id`, the target and dispatcher, working directory, timestamps, exit code, and the adapter's `acpSessionId` once available. If the owner dies before it saves a result, Taube reports `interrupted` with exit code 130 and `failure.code: "owner_lost"`. The finish time uses the last lease renewal or, if the lease is missing, the time Taube detected the loss. It is always at least the session start time.

A running dispatch renews its lease every 15 seconds. If Taube can verify that the owner is alive, the session stays running. When process identity is unknown, for example across PID namespaces, a missing lease or a lease older than 90 seconds marks the owner as lost. On a host suspended longer than 90 seconds, a reader in another PID namespace can mark a live session interrupted. Its runner aborts when it wakes and finds the terminal record. A reader that can verify the owner in the same namespace keeps it running. The record lock supports processes and containers on one kernel. Sharing a Taube home between hosts over a network filesystem is unsupported.

### Read sessions by caller

Use `taube sessions [list] --output text` or `taube sessions watch --output text` for a terminal view. List prints a header and one line per session. Watch prints one line per session in a snapshot, one per status update, and `(no sessions)` after the timestamp for an empty snapshot. The timestamp is the recorded start time for list and the UTC emission time for watch.

Each row shows the time, first eight characters of the session ID, request ID, target, status, model/effort and context usage (used/size). A dash marks a missing value. The model comes from `reportedModel` when available, then the confirmed adapter option (which can be an alias), then the requested model. Effort uses the confirmed value when available and otherwise the requested value. Text formatting is unstable. Programs should use JSON, the default for both commands.

Use the caller pair with `sessions list`, `sessions turns`, and `sessions wait`. The pair selects work for one conversation across dispatchers in the selected Taube home. Taube Monitor uses this scope for its list and transcript reads.

```sh
taube sessions list --caller-harness claude --caller-session-id "$conversation_id"
taube sessions turns "$session_id" --caller-harness claude --caller-session-id "$conversation_id"
taube sessions wait "$session_id" --caller-harness claude --caller-session-id "$conversation_id"
```

Taube matches the exact stored host and conversation ID from a `detected` or `provided` caller. For an older record with no `caller` field, Taube matches only the exact dispatcher `NAME:ID`, such as `claude:CONVERSATION_ID`. A null, unknown, incomplete, or different caller cannot match through the dispatcher. The query uses the supplied pair regardless of the invoking shell's caller or dispatcher.

Supply both flags exactly once and omit `--mine`, `--dispatcher`, and `--all`. Combine the caller scope with `--status` for lists or `--watch` for turn history. If a request ID is shared by several matching sessions, use the Taube session ID. Caller filtering uses the same local file permissions as dispatcher filtering.

With caller scope, `sessions wait` accepts an existing Taube session ID or request ID. Use a dispatcher scope to wait for a request ID to register.

### Choose the dispatcher

Taube chooses the dispatcher for dispatch, resume, and continue in this order.

1. An explicit `--dispatcher ID`.
2. The exact value of a nonblank `TAUBE_DISPATCHER`.
3. A single conversation ID from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, prefixed by `codex:` or `claude:`.
4. The accepted manual pair as `NAME:ID`.

A dispatched agent receives its own Taube session ID as `TAUBE_DISPATCHER`. Its default list shows its direct children. If dispatch finds no dispatcher, it records a null dispatcher. For example, this can happen with a detected Grok caller. Use `--all` to see these records. A process ID helps Taube detect interrupted work.

Set `LOSOFT_TAUBE_HOME` to choose where Taube stores session metadata, authentication results, and turn history. The default is `~/.taube`. Taube resolves relative paths from the directory where you invoke it.

Run `taube --print-home` to check the resolved path. For follow-up commands, use that absolute path in `LOSOFT_TAUBE_HOME`, especially when working from another directory. The probe creates no directories, reads no stored data, and starts no adapters. A path with a line break causes an error.

If you still set `LOSOFT_TABE_HOME`, set `LOSOFT_TAUBE_HOME` to the same directory to keep your history. Taube reads the old spelling only when the canonical variable is unset or blank. Child processes receive the resolved path in `LOSOFT_TAUBE_HOME`.

New dispatches save their full prompts and visible assistant replies locally by default in `turns/<session-id>.ndjson` under that directory. These can contain source code or other private material. Session listings and status watches expose metadata. Turn history is read separately, for one session at a time. Dispatcher filters share the file permissions of the local OS account.

### Identify the calling conversation

Try `dispatch`, `sessions resume`, or `sessions continue` without caller flags first. If Taube can detect one caller with a conversation ID, it records that caller as `detected`.

| Error code | Action |
| --- | --- |
| `caller_required` | Retry with `--caller-harness NAME --caller-session-id ID`. Taube has no usable caller conversation ID. |
| `caller_ambiguous` | Retry with the same pair. Taube could not resolve competing caller signals or read the inherited signal snapshot. |
| `caller_conflict` | Omit both flags and retry. The pair differs from the detected caller. |
| `caller_invalid` | Supply both flags exactly once with valid values. |

Caller errors exit with code 1 before registration. With `--output json`, the result includes `errorCode` and `sessionId: null`. The stderr diagnostic includes the same code. Use `taube surfaces --caller` to inspect detection. If the probe cannot detect a caller, it returns `unknown`.

A manual harness label starts with an ASCII letter or digit. It can also contain dots, underscores or hyphens. Use a label such as `opencode` or `github-actions` regardless of the ACP target. Supply a nonblank ID from the calling harness. For automation without conversations, use a stable identifier for the invoking job. If detection fails, Taube records the pair as `provided`. A pair that matches a detected caller keeps `detected`.

If the manual pair supplies the dispatcher, reuse it on resume and continue. Both commands still look up the source in the selected dispatcher scope. For list, wait, watch, turns, send, and compact, select that scope with `--dispatcher NAME:ID` or set `TAUBE_DISPATCHER` for the lookup.

This GitHub Actions example retries after a caller detection error. It uses the job identity from the workflow environment and assumes no dispatcher is set. For matrix jobs, include the matrix dimensions that identify the job. See [GitHub Actions variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables).

```sh
caller_id="$GITHUB_REPOSITORY/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT/$GITHUB_JOB"
taube dispatch codex --detach --request-id review --prompt-file review.md \
  --caller-harness github-actions --caller-session-id "$caller_id"
taube sessions wait --dispatcher "github-actions:$caller_id" --request-id review
```

`sessions list`, `watch`, and `wait` show the saved `caller`. Two records can share `"dispatcher": "review"` and have different `caller.conversationId` values. Older records can omit `caller` or its source. Reading them preserves the original attribution.

| Caller host | Conversation ID in the environment that launched Taube |
| --- | --- |
| `claude` | `CLAUDE_CODE_SESSION_ID` in Claude Code subprocesses. [Claude Code environment variables](https://code.claude.com/docs/en/env-vars) |
| `codex` | `CODEX_THREAD_ID` |
| `grok` | `GROK_SESSION_ID` when supplied. Grok Build 1.0.98 documents it for hooks in its installed user guide (`10-hooks.md` and `05-configuration.md`). Ordinary tool shells can lack it. |

Taube captures the caller at invocation, including for a detached dispatch. Resume and continue capture the caller of the new invocation. A send to a running session keeps its original registration.

The read-only caller probe shows `unknown` for a missing ID or conflicting host signals. A tool-call or hook marker can signal a conflict even when only one host supplies an ID. Taube passes adapters a snapshot of their inherited caller signals. Nested Taube commands ignore matching values. If a host filters out the snapshot or starts outside Taube, an inherited ID can look current when the inner host supplies no competing signal.

| Field | What Taube records |
| --- | --- |
| `dispatcherCwd` | The Taube process’s working directory at invocation. A host shell can change directories before running Taube. |
| `dispatcherProject` | The Git worktree root found from that directory, or the invocation directory if discovery fails. |
| `cwd` | The requested target directory, resolved to an absolute path. Resume and continue reuse the source’s target directory. |
| `id` | The local Taube session ID. |
| `acpSessionId` | The target adapter’s session ID after attachment. |

The calling harness’s own working directory can differ from both recorded directories. Taube has no independent observation of it. Older records can omit the invocation directory fields.

## Coordinate parallel dispatches

Give each job a request ID before launching it. A name stays reserved while its session record exists, including after the job finishes. Named dispatches require a local session store with hard-link support. Run the following dispatches from a caller Taube can detect. Use the same dispatcher for the dispatches and wait.

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt-file implementation.md
taube dispatch codex --detach --request-id tests --prompt-file tests.md
taube sessions wait --request-id implementation --request-id tests --include-response --timeout-ms 300000
```

You can also run different agents in the same batch. This example asks Codex to summarize the changes and Claude Code to review them.

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt 'Summarize the changes.'
taube dispatch claude --detach --request-id review --prompt 'Review the changes for regressions.'
taube sessions wait --request-id implementation --request-id review --include-result
```

### Send the same brief to a group

```sh
taube dispatch --detach --group compare --prompt-file brief.md --worktree \
  --target 'codex,model=MODEL,effort=high,label=first' \
  --target 'claude,model=MODEL,effort=high,label=second' --result-dir answers
taube sessions wait --group compare --include-result
```

Replace each model and effort with values supported by its target. Supply at least two quoted `--target TARGET[,model=ID][,effort=LEVEL][,label=NAME]` options and `--detach`. Values may contain equals signs. Commas delimit fields. Each participant gets the same prompt, including when you supply it on stdin. Positional targets and top-level `--model`, `--effort`, `--session`, `--alias` and `--request-id` belong to single dispatches.

Group names are unique per dispatcher. Omit `--group` to generate `g-<8 hex>`. Group names and labels start with an ASCII letter or digit and permit up to 64 letters, digits, underscores and hyphens. Labels default to `<one-based index>-<target>` and must be unique ignoring case. Choose another label for `lock` or an overlong default. Each member gets request ID `<group>.<label>`. The receipt gives the group name and one indexed participant per worker. All workers register before any adapter starts. Each takes its own queue slots as capacity permits. A registration failure keeps the name reserved and stops the entire launch.

Use `sessions list --group NAME` and `sessions stop --group NAME` to select the roots. Use the original dispatcher for lookups. A group wait follows continuations unless you pass `--exact`. It returns members in index order and counts completed, failed and interrupted members. Exit 0 means the results were delivered, including failures. A timeout exits 1 with pending labels on stderr and empty stdout. Use `--any` for partial results. A missing registration has a `registrationError` and no turn. Compare concrete model IDs only when `reportedModelSource` is `adapter`. Use `--result-dir DIR` to save one answer per recorded turn-bearing member.

For write-capable permissions, including `--accept-edits`, `--permission-mode caller` and allowances beyond read, search, think or fetch, pass `--worktree` or explicitly opt into concurrent writes with `--shared-cwd`. A bare `--worktree` creates one branch and directory per member from the same base. Receipts show `changes: null`; wait entries report sampled changes. Inspect pending permission requests with `sessions permissions --group NAME --wait` and answer through `sessions permission` using the listed session ID.

The caller chooses the winner. Ordinary prune keeps branches with commits. To discard one member's worktree and commits, preview the removal and then apply it to that member's session ID.

```sh
taube sessions prune --remove-worktree ID --discard-commits
taube sessions prune --remove-worktree ID --discard-commits --apply
```

### Wait and collect results

To process jobs as they finish, add `--any`.

```sh
taube sessions wait --any --request-id implementation --request-id tests
```

The first qualifying snapshot returns all selected terminal jobs in `sessions`, IDs of running and queued sessions in `pendingSessionIds`, and scoped request names awaiting registration in `pendingRequestIds`. For the next wait, pass only those pending selectors. A job that already finished will otherwise be returned again.

In a dispatcher scope, the wait can start before a named job registers. Use `--timeout-ms` to bound the time spent waiting for registration and completion. A wait by session UUID requires an existing session. To wait for the latest run linked to an alias, pass `--alias NAME` instead of or next to `--request-id`, and repeat it for several aliases. The same caller and project rules apply as for dispatch, and an explicit `--dispatcher ID` must match the alias's dispatcher. The wait resolves an alias when it starts, so the alias must already exist. The wait also returns jobs that finished before it started. Read each record’s `status` and `exitCode` for the outcome. Add `--include-response` to receive the last turn’s answer as `response` on each record. Interrupted turns may contain partial text. An empty recorded reply is `""`. A session without a recorded turn returns `null`. Use `sessions turns` for the complete conversation. A detached dispatch prints one JSON receipt with `status: "registered"`, `sessionId`, `requestId`, `target`, and `dispatcher` after the session is registered. For a detached follow-up, it also includes `resumedFromSessionId`, the source run's ID. Inspect its outcome with `sessions wait` and its replies with `sessions turns`. A foreground dispatch writes the answer to its stdout. To send a follow-up to the running implementation job, use `taube sessions send --request-id implementation --prompt 'Include the migration check.'`.

On each update, wait follows the selected ID, request ID or alias to the newest run in its conversation, including retries. If that run is outside the selected scope, use a wider scope or pass `--exact` to stay on the initially resolved run. Wait includes queued messages before reporting completion. Each record gives the returned run’s `id` and the run-local `turnNumber` of its latest recorded turn, or `null` before the first turn. When wait follows a continuation, `followedFrom` gives the original session ID.

Use `--include-result` with either wait mode for a single `result` object containing `text`, `source` and `turnNumber`. A `final` source identifies the final assistant message. A `transcript` source contains the latest completed turn’s streamed response and can include progress messages. Failed or interrupted sessions, missing journals, and unfinished turns return `result: null`.

When a foreground or detached runner records a failure or interruption, the saved session record includes an `error` string. Taube strips terminal escape sequences and normalizes whitespace and control characters, then limits the message to 1,024 UTF-16 code units. A longer message keeps its start and its end, joined by ` … ` in place of the omitted middle. The field is available in `sessions list`, `sessions watch`, and `sessions wait` with or without `--include-result`. Older records can omit the field or have a null value.

To keep long answers, use `taube dispatch <target> --result-file answer.md`. A relative path starts in the directory where you invoke Taube, even with `--cwd`. Taube writes the latest turn’s final response, falling back to its recorded assistant text, including partial answers from failed or interrupted runs. It writes UTF-8 bytes with no added newline and atomically replaces an existing file without prompting (mode 0600). An empty reply creates an empty file. With no recorded turn, the destination stays untouched.

A detached receipt gives the planned absolute `resultFile` with `resultFileSource: null`. The terminal record and wait entry give the actual path and source (`final` or `transcript`). A write failure leaves the run status intact and sets `resultFile` to null with the reason in `resultFileError`. A wait that only reads this outcome can succeed even if the worker’s write failed.

After a `sessions send` receipt, use `taube sessions wait ID --result-file answer.md`. For several sessions use `taube sessions wait ID1 ID2 --result-dir answers`. Taube creates the directory and writes one Markdown file per returned session, including with `--any`. It uses the request ID for safe, distinct names and the session UUID otherwise.

Use `--include-final-response` with either wait mode to receive `finalResponse` separately. It contains the final assistant text of the latest successfully completed turn when the adapter supplies a final-answer marker or identifiable assistant messages. Older journals, incomplete turns and adapters without usable message boundaries return `null`. In `response`, two newline characters separate identified assistant messages. Streamed chunks of one message and text without message identifiers or phase markers keep their original spacing. New transcripts omit child-agent text and history replayed while resuming a session. Combine it with `--include-response` when you need both the full streamed reply and the final message. `sessions turns` retains the full conversation.

### Stop a session

Use `taube sessions stop ID` or `taube sessions stop --request-id NAME` with the same dispatcher scope as `sessions send`. On acceptance, stop exits zero and prints `{"sessionId":"…","status":"stopping"}`. The foreground dispatch exits 130 and retains partial output. Its JSON result reports `status: "interrupted"` and `exitCode: 130`. For a detached dispatch, the launcher exits at registration. Read the worker’s terminal record with `taube sessions wait ID` or `taube sessions watch --id ID --status finished --once`. A successful wait exits zero even when a selected job was interrupted. For a lost owner, stop closes the record and prints `{"sessionId":"…","status":"interrupted"}` with exit code zero, including on repeated stops. Stop exits nonzero for other finished sessions, missing sessions, older runners without stop support, or an unconfirmed receipt. If acceptance is uncertain, check the session record.

To redirect the agent instead of ending the run, use [`sessions send --interrupt`](#interrupt-the-running-turn).

Sessions created by 0.5.x lack leases. Taube can still detect a dead owner from its process identity or boot history. If the owner’s state is unknown and the stop channel is unreachable, use `taube sessions stop ID --force` to mark the session interrupted. A live 0.5.x runner in another namespace can continue working after a forced stop.

On Linux, Taube terminates background processes that keep its run marker when a dispatch finishes or stops. This includes shells in a separate process group. Taube needs to be able to read process environments in `/proc`.

A detached shell can outlive the dispatch on other platforms or if Taube cannot read the marker. To stop it, check the PID against the command and working directory. Then run `kill PID` on Unix or `Stop-Process -Id PID` in PowerShell.

## Choose a model and effort

The dispatch JSON reports `selection.requested` for the requested model and effort and `selection.confirmed` for the values the adapter reported. A null value means the corresponding setting was omitted or unreported. This identifies the adapter’s selection, which can be a model alias. Taube verifies requested settings before the first turn of each run. Later turns use the adapter’s current settings, and updates such as an in-session `/model` change are saved in `selection.confirmed`.

Use a value from the target's `effortIds`. If Taube rejects an unsupported `--effort`, the error lists the advertised values. If the adapter advertises no values, the error says whether it supplied an effort option.

When `sessions resume`, `sessions continue`, or a follow-up to a finished run via `dispatch --session` or `dispatch --alias` loads a native session, Taube uses the source’s last confirmed model and effort as `selection.requested`. It restores the model before the effort and checks the adapter’s reported values before sending the prompt. If it cannot restore and confirm a saved value, the follow-up fails with an error. When Taube records a failed or interrupted restoration, `sessions continue` retries the original requested values. For any setting without a prior confirmation, Taube uses the adapter’s loaded setting.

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

The first command previews the finished sessions eligible for removal. The second removes the selected local session records and their recorded conversations. The default scope is the caller’s dispatcher. If Taube cannot identify it, supply `--dispatcher ID` or `--all`. Use `--all` to include other dispatchers. Age is measured from the recorded finish time. Sessions still running or without a reliable finish time are skipped. The working directories shown in Flugbuch are outside the scope of pruning.

Both commands print a JSON summary. `mode` is `preview` or `applied`. `selectedIds` and `selectedCount` identify and count eligible sessions. `deletedCount` counts sessions removed and is zero in preview mode. If any removal fails, Taube lists the affected IDs in `failedIds`, prints the errors on stderr and exits 1.

Preview and apply both save interrupted records when Taube detects a lost owner. When apply deletes a session, it also removes the session’s lease and lock files.

With `--apply`, Taube also removes permission descriptors for workers it can confirm have stopped in the selected dispatcher scope. This cleanup applies at any session age.

### Remove a dispatch worktree

Ordinary age-based prune keeps a worktree and its records while it is in use, dirty, detached from its recorded branch, or its branch has moved beyond the base. It removes a clean, idle worktree still on its original branch and base commit. Preview the outcome before applying it.

```sh
taube sessions prune --remove-worktree ID --dispatcher review
taube sessions prune --remove-worktree ID --dispatcher review --apply
```

This command targets one worktree and keeps the session record. Applying it discards uncommitted changes. A branch with new commits stays. To discard those commits too, preview with `--discard-commits`, inspect the commit list, then add `--apply`. This also permits removal of an otherwise unreachable detached HEAD. Unmerged commits discarded this way may be recoverable only through the reflog. Merging and opening pull requests are up to the caller.

A running session or an orphan whose adapter may still be alive blocks removal. Older runners cannot participate in the path lock. Avoid running one during removal. If Taube cannot verify an orphan’s adapter process, check that it has stopped before removing the worktree manually with Git.

The prune report lists retained worktrees and reasons in `keptWorktrees`. If another Git process moves or checks out the branch during deletion, inspect `keptBranches`. If prune is interrupted after deleting the ref but before repairing a concurrent checkout, run `git branch taube/<name> <base>` using the start commit from the record.

## Watch sessions

Use `taube sessions wait ID --include-result` to collect the result. Use continuous `taube sessions watch --id ID` for live metadata. It exits when that run finishes.

`taube sessions watch` watches your own dispatches by default. In JSON mode it first prints one JSON line with `type: "snapshot"` and the matching `sessions` array. After the snapshot, each `type: "status"` line contains one new or updated session in `session`. A continuous watch emits updates for changes to status, `acpSessionId`, `permissionPending`, context window, confirmed model, confirmed effort, or reported model. After records are pruned, the watch sends a replacement snapshot. List and wait derive the current status from the record and lease. Watch, stop, and prune also save detected owner losses under the session’s record lock.

With Claude ACP 0.114.0, `/effort` changes the effort inside the running Claude session, but the adapter does not report that change over ACP. The watch and session record keep the last effort the adapter confirmed.

To check this, start `taube sessions watch --dispatcher effort-check` in one terminal. Then run the following command in another terminal using the same Taube home.

```sh
taube dispatch claude --dispatcher effort-check --effort low --prompt '/effort high'
```

Claude confirms the change to `high`. In the watch output, the completed session still shows `"effort":"low"` under `session.selection.confirmed`.

Session records from `list`, `watch`, and `wait` include `contextWindow` once an adapter reports valid ACP context usage. The `used` and `size` fields give the current usage and total capacity in tokens. Finished records keep the last reported values.

```sh
taube sessions watch                            # Stream your dispatches
taube sessions watch --once --status finished   # Wait for the next terminal outcome
taube sessions watch --id "$session_id" --once  # Wait for one known Taube session
taube sessions watch --request-id tests --once  # Select a registered job by name
```

With `--once`, the command waits silently, prints one matching status event, and exits. With `--id`, a finished session returns immediately when it matches the filter. If its terminal status cannot match the filter, the command exits with an error. Use the Taube `id` from `sessions`. The usual `--dispatcher ID`, `--all`, and `--status` filters also apply. The caller pair is available only for `--alias` lookup. Read `session.status` and `session.exitCode` for the dispatch outcome. The watch command’s own exit code reports whether it delivered the event successfully.

When the selected session finishes, a continuous watch with `--id` exits with code 0. Only if the final record matches `--status` does the watch print it. A matching final record appears in the initial snapshot or a status event.

A shell tool that returns output only when a command exits can use `--once`. A tool that consumes streaming stdout can use the continuous form. The watcher reports the latest observed state, so a short dispatch may first appear as finished. Press Ctrl-C to stop a watch early.

## Inspect a conversation

```sh
taube sessions turns "$session_id" --mine
taube sessions turns "$session_id" --watch --all
taube sessions turns --request-id implementation --watch
```

By default, the command returns one JSON object. Named lookups use the current dispatcher. When a name is ambiguous under `--all`, select one dispatcher with `--dispatcher ID`. With `--watch`, Taube emits one JSON snapshot per line as the conversation changes and exits after the final snapshot. Each started turn has a number, status, timestamps, its original prompt and the visible assistant response. Follow-ups accepted by `sessions send` get their own turn when the adapter receives them. A session from before recording was introduced reports `available: false`.

Each turn with timed output or activity has an `events` array in journal arrival order. Text segments split at assistant message boundaries and intervening events. A tool call keeps its original position as its status changes. It includes a structured, redacted title, kind, optional tool name, start time and finish time. A null finish time means the tool was still open at the last update.

Tool events always carry `toolCallId`. Permission events omit `toolCallId` when it is longer than 256 UTF-16 code units. Each turn, and the events buffered before a prompt starts, admit up to 1000 distinct tool IDs. `omittedEvents` counts omitted initial tool observations; repeated invalid IDs, and overflow IDs beyond the deduplication limit, can count more than once. A run that ends before its first prompt keeps at most 1000 tools in `runEvents`; run-level omissions have no counter. An oversized ID does not set `firstOutputAt`.

Permission events keep their request ID, redacted description, offered options and request time. An admitted caller request includes its expiry. Watch the same event for its decision time and selected option. The `outcome` values are `pending`, `selected`, `denied`, `expired` and `cancelled`. The `decidedBy` values are `caller`, `deny`, `expiry`, `allowance`, `adapter`, `runner`, `interrupt` and null. Consumers treat unknown values as opaque strings. Correlate permission events by `requestId`. A valid `toolCallId` stays on the permission event even when the tool cap excludes the tool.

| outcome | decidedBy | optionId / optionKind | Cause |
| --- | --- | --- | --- |
| `pending` | `null` | null | Taube observed the request. A non-null `expiresAt` means Taube admitted it for a caller answer. With `expiresAt: null`, a `deny` or `runner` decision immediately replaces the pending event. |
| `selected` | `caller` | set | The caller answered with `--option`. A `reject_*` option kind means the caller rejected the request. |
| `selected` | `allowance` | set | An `--allow` spec matched. The `allowance` field holds that spec. |
| `denied` | `deny` | null | The permission mode was `deny` (the default). |
| `expired` | `expiry` | null | The caller did not answer before `expiresAt`. |
| `cancelled` | `caller` | null | The caller answered with `--cancel`. |
| `cancelled` | `adapter` | null | The adapter withdrew the request. Taube records `runner` if the connection was already aborted. |
| `cancelled` | `runner` | null | The run or connection ended, caller mode did not admit the request, or the end of a turn or run projected a pending request as cancelled. For a projected decision, `decidedAt` equals `finishedAt` and can be null. |
| `cancelled` | `interrupt` | null | An interrupt cancelled the turn. Each pending request of that turn is recorded once. A later answer to it returns `{"error":"stale"}`. |

Selection events show the previous and new model or effort. Display a selection dated before the turn start above its prompt. Display other events below the prompt in array order. A run that ends before its first prompt can have top-level `runEvents` and an empty `turns` array. Use the session status for its end line.

Old journals and empty turns can omit `events`. Display the prompt, the response at the turn start, and the end line in that case. Queued messages include `messages[].prompt` and `messages[].queuedAt` when recorded. A discarded message can carry `reason`: `interrupt` (dropped by `--discard-queued` or the replacement of an interrupt that did not run) or `forced_stop` (dropped by a forced stop after an interrupt).

A turn that an interrupt ended has `status: "interrupted"` and an `interruptedBy` object with `messageId`, `dispatcher`, optional `caller`, `at` and `outcome`. With `outcome: "redirected"`, the turn's `stopReason` is `cancelled`, and the next turn of the same run carries `messageId` equal to `interruptedBy.messageId`. Each turn has exactly one journal `end` entry and one `turn_end` delta; for a redirected turn, both carry `interruptedBy`, and the next turn's `start` follows them. With `outcome: "forced_stop"`, the `stopReason` is null, the run ended and no turn carries the message. An `interrupted` turn without `interruptedBy` ended for another reason, such as a stop request or a lost owner. Use the message ID and status for older entries. Read journals with a CLI at least as recent as their writer.

Session records and foreground dispatch and wait results include UTC `startedAt`, `finishedAt` and `timing`. Each turn's `firstOutputAt` is the earliest recorded assistant text or tool start, or null. Run timing includes the earliest turn output, elapsed milliseconds with any caller permission pending (`permissionWaitMs`), and the sum of queue delays for delivered follow-ups (`queueWaitMs`). The initial prompt contributes zero queue delay.

The session's `selection.confirmedAt` gives the time the current model and effort were confirmed. Repeated confirmations retain it. During resume, Taube omits the time until restoration succeeds and preserves the source time when both confirmed values match.

### Stream conversation deltas

Use `taube sessions turns ID --watch --deltas` for incremental NDJSON. Each line has a `type` and an integer `seq`. The first line has sequence 0. Expect each subsequent line to increment it by one, including another snapshot. Restart the command on a gap. Taube Monitor and clients that consume full snapshots can continue using plain `--watch`.

| Type | Fields and reader action |
|------|--------------------------|
| `snapshot` | Replace the entire state with the full snapshot on this line, excluding `type` and `seq`. Expect this first and accept it again at any time. |
| `turn` | Add the `turn` object with its `number`, `startedAt`, `prompt`, running `status` and optional `messageId`. Initialize `response` to an empty string, `omittedEvents` to 0, and `firstOutputAt`, `finishedAt` and `stopReason` to null. |
| `turn_update` | Merge `fields` into the turn numbered by `turn`. Updates can set `firstOutputAt` and `omittedEvents`. |
| `event` | Set the turn's event at `index` to `event`, replacing any previous value. A null `turn` addresses top-level `runEvents`. Create the array on first use. |
| `text` | Append `responseAppend` to the numbered turn's response. Append `append` to the text event at `index`. On creation the line supplies its `at` timestamp. For untimed text from a 0.4.x writer, `index` is null and only the response changes. Leave `events` absent until a timed text or activity event arrives. |
| `turn_end` | Set the numbered turn's `status`, `finishedAt` and `stopReason`. Copy `finalResponse`, `reportedModel` and `interruptedBy` when present. |
| `message` | Insert or replace `message` in queue order by `messageId`. It includes delivery `status`, nullable `turnNumber` and, when recorded, `prompt`, `queuedAt` and a discard `reason`. |
| `session` | Replace session metadata. Copy `available`, set `permissionPending` when present and delete it when omitted. Use `status` only for the stream lifecycle. A terminal status ends the stream. |

When a turn or run ends, project any pending permission in its events as `outcome: "cancelled"`, `decidedBy: "runner"`, with `decidedAt` equal to its `finishedAt` (possibly null). The stream sends the same indexed event replacement. On owner death, it also sends the interrupted turn and any changed message delivery states before the terminal session line.

### Watch jobs in Taube Monitor

Open [Taube Monitor](https://github.com/lorenzh/taube-monitor) to follow local sessions and inspect their conversations in a terminal. The monitor can show jobs from one calling conversation. See [Read sessions by caller](#read-sessions-by-caller) for that scope.

```sh
npx @losoft/taube-monitor
```

Add `--demo` to try it with sample sessions. The monitor needs Bun 1.4.2 or later.

## Stream contract

`@losoft/taube/contract` exports the types of the JSON that `taube sessions watch` and `taube sessions turns` print. A program that reads these streams can import the types instead of copying them.

```ts
import {
  contractVersion,
  sessionStatuses,
  type SessionEvent,
  type TurnDelta,
  type TurnsSnapshot,
} from "@losoft/taube/contract";
```

| Output | Type of one line |
|--------|------------------|
| `taube sessions watch` | `SessionEvent`: a `snapshot` with `SessionRecord[]`, or a `status` with one `SessionRecord` |
| `taube sessions turns ID`, also with `--watch` | `TurnsSnapshot`, whose turns hold `TurnEvent` entries |
| `taube sessions turns ID --watch --deltas` | `TurnDelta` |

The module also exports two values. `sessionStatuses` lists every session status. `contractVersion` is a number that rises with every breaking change to the contract. The contract has no parser: parse each line with `JSON.parse` and treat the result as the exported type.

The contract covers these two commands in JSON output. It does not cover text output, the results of `sessions list` and `sessions wait`, or the dispatch receipt.

An older `taube` binary omits fields that a later release introduced, so these fields are optional. Where the first release is known, the type's comment names it, for example `Since 0.7.0.` Treat an absent optional field as unknown, not as empty. Ignore fields that the types do not list, so that a reader keeps working when a later release adds one.

### Stability of the contract

Removing or renaming a field, changing its type, making an optional field required, or removing a value from a union breaks readers. Before 1.0, such a change needs a pull request title with `!` and ships in a minor release, never in a patch release. It also raises `contractVersion`. Adding an optional field, a new line type or a new union value is not a breaking change, so write readers that skip values they do not know.

## Send a follow-up

Use the Taube `id` from `taube sessions --status running`. The current dispatcher is the default scope. Use `--dispatcher ID` or `--all` for another scope.

```sh
taube sessions send "$session_id" --prompt 'Also check the migration tests.'
taube sessions send "$session_id" --prompt-file ./review-notes.txt
```

If the selected run has finished, `sessions send` prints a next step. Use the printed `sessions resume` command for a completed run or `sessions continue` for a failed or interrupted run. If the record lacks a dispatcher or native ACP session ID, the hint suggests a fresh dispatch to the recorded target. When sending by alias, retry in a moment if you just started a follow-up.

With no input flag, `sessions send` reads stdin. It returns a JSON receipt with `sessionId`, `messageId`, and `status: "queued"` after a current runner accepts the message. Use `sessions turns --request-id NAME --watch` for a named request or `sessions turns --alias NAME --watch` for an alias to follow that ID in `messages`. A queued message has delivery status `queued` before transmission, `delivered` with its `turnNumber` once sent to the adapter, or `discarded` if the runner ends first. If the worker dies during transmission and cannot record the outcome, the message reports `unknown`. A delivered turn carries the same `messageId`. Older running Taube receivers can accept a follow-up but omit `messageId` from the receipt. Read the turn's own status to check whether the adapter completed it. The target receives it on the **same ACP session** when the current turn finishes. Follow-ups run in the order Taube accepts them. A foreground `dispatch` streams the replies in order, separated by a newline. In JSON mode, its `text` field contains the combined replies.

### Interrupt the running turn

To redirect an agent now, add `--interrupt`. Taube sends ACP `session/cancel` for the running turn. When the adapter acknowledges the cancel, Taube sends the replacement in the same ACP session and run. The agent keeps its context.

Taube exposes the acknowledged cancellation to `sessions wait --exact-turn` while the replacement is still pending. When the adapter confirms the replacement, Taube writes the cancelled turn's end with `interruptedBy`. It records the discarded backlog next, then the replacement turn. A turn update or permission request from the replacement confirms it. A response to the replacement also counts, including an error response. Session-wide updates such as usage leave the replacement unconfirmed.

One grace period covers the cancel and the handoff. If the handoff has yet to be confirmed and saved at the deadline, the sender gets `outcome_unknown`. The outstanding prompt can still be interrupted. If confirmation comes later, Taube still records the redirect and applies `--discard-queued` to the original backlog. If the adapter is lost before confirmation, Taube writes the cancelled turn's end without `interruptedBy`.

```sh
taube sessions send "$session_id" --interrupt --prompt 'Stop the refactor. Fix the failing test first.'
taube sessions send --request-id implementation --interrupt --discard-queued --prompt-file ./new-plan.txt
```

| Option | Effect |
| --- | --- |
| `--discard-queued` | Discard the messages that were queued when the interrupt arrived. They report `status: "discarded"` with `reason: "interrupt"`. Messages sent later stay queued. Without it, queued messages keep their order behind the new message. |
| `--force` | Interrupt a session that another dispatcher owns, or a session without an owner. Without it, only the owning dispatcher can interrupt. A forced interrupt needs an actor that Taube identifies from the environment: `TAUBE_DISPATCHER`, or a caller conversation that Taube detects. |
| `--interrupt-timeout-ms MS` | Allow `MS` (default 10000) for both cancellation and confirmation of the replacement. Forced-stop cleanup can take longer. |

Taube identifies the interrupting dispatcher from the environment, not from `--dispatcher`, which only selects the session. It uses `TAUBE_DISPATCHER`, otherwise the caller's default dispatcher. For a session started with `--dispatcher ID`, set `TAUBE_DISPATCHER=ID` to interrupt it without `--force`. Caller options such as `--caller-harness` only select the session. It records the actor in `interruptedBy` and in the session record's `interrupted` list. With `--interrupt`, every result is one JSON line on stdout:

| Result | Exit | Meaning |
| --- | --- | --- |
| `{"sessionId","messageId","status":"delivered","turn":4,"interrupted":{"turn":3,"at":"…"},"discarded":["…"]}` | 0 | Turn 3 was cancelled and turn 4 started with the message. |
| `{"sessionId","messageId","status":"queued","interrupted":null}` | 0 | No turn was running, or the turn finished before the cancel took effect. The message is an ordinary follow-up without the interrupt note. |
| `{"sessionId","messageId","status":"forced_stop","interrupted":{"turn":3,"at":"…"},"next":"taube sessions continue ID"}` | 2 | The turn ignored the cancel for the whole grace period. The runner stopped its adapter. The run ended `interrupted` with `failure.code: "interrupt_timeout"`. The message and the remaining queue are discarded with `reason: "forced_stop"`. Taube prints this receipt only after the journal and the session record are saved. Otherwise the result is `outcome_unknown`. |
| `{"sessionId","status":"error","code":"…","message":"…"}` | 1 | The interrupt failed. The same message goes to stderr. |

Error codes are `usage`, `not_found`, `not_running`, `not_owner`, `interrupt_pending`, `unsupported` and `outcome_unknown`. A second interrupt while one is pending fails at once with `interrupt_pending`; Taube sends only one cancel. When the run ends for another reason before the redirect, Taube keeps that outcome, records the message as discarded and returns `not_running`. A runner from an older Taube version returns `unsupported`, and nothing is sent to it.

The cancel answers each pending permission request of the turn as `cancelled` with `decidedBy: "interrupt"`. A later `sessions permission ID REQUEST_ID --option …` for such a request prints `{"error":"stale"}` and exits 1, also after the run has finished.

A foreground `dispatch` stays attached. It writes `taube: turn 3 interrupted by DISPATCHER` to stderr and exits with the final code of the run. Its JSON result, `sessions watch` and `sessions wait --include-result` include `interrupted: [{turn, messageId, dispatcher, at, outcome}]` in turn order. A wait follows the run to its final result. To wait for one turn of a run, also when an interrupt ended it, use `sessions wait ID --exact-turn N`:

```sh
taube sessions wait "$session_id" --exact-turn 3 --include-result
```

The entry has `exactTurn: {number, status, stopReason, finishedAt, interruptedBy?}` and `turnNumber: N`. With `--include-result`, `result` is the turn's answer when it completed, or `null` when it was interrupted or failed. If the adapter has acknowledged the cancel, the wait can return before the journal has the final `interruptedBy` link. The wait exits 1 on timeout or when the run ended without turn N.

A cancelled turn can leave partial edits in the working tree. Taube does not roll them back. The interrupt note asks the agent to check the current state first. Set `defaults.interruptNote` to `false` to send the message unchanged.

The queue lives in the dispatch process and accepts up to 16 waiting messages of up to 1 MiB of UTF-8 text each. Local senders connect to the dispatch over loopback using a temporary private endpoint file in the Taube home. Taube keeps message text out of that file. Environments that block local connections can still run one-shot dispatches. A failed turn, or a turn ended by a stop request, ends the dispatch and discards any waiting messages. A turn cancelled by `--interrupt` does not end the dispatch. Use `sessions watch --once --id` with the Taube ID to check the final outcome. A finished dispatch is closed to further messages.

## Targets and launchers

| Alias | Registry ID |
| --- | --- |
| `codex` | `codex-acp` |
| `claude` | `claude-acp` |
| `grok` | `grok-build` |
| `copilot` | `github-copilot-cli` |
| `droid` | `factory-droid` |
| `qwen` | `qwen-code` |
| `amp` | `amp-acp` |
| `mistral` | `mistral-vibe` |

Dispatch and install accept registry IDs and aliases. Install hints use registry IDs. For Grok, run `taube install grok-build npx`. Target IDs match `^[a-z0-9][a-z0-9_-]*$`.

1. Use an exact full user overlay entry with `x-taube.argv`. If there is no match, check for an exact legacy `config.json` agent.
2. Resolve a registry alias, or use the supplied registry ID.
3. Look up the entry in the merged index. Precedence runs from user overlay to bundled overlay, official cache and bundled snapshot.
4. For an unknown ID, check the error for matching aliases or executable names and use the suggested registry ID.

Save user overrides in `registry.json` under `taube --print-home`, normally `~/.taube`. The file is an array of entries keyed by `id`. A partial entry patches an existing registry agent. A full entry adds an agent and must follow the ACP agent schema, including `id`, `name`, `version`, `description`, `distribution` and the schema’s license requirements. User fields override bundled fields, which override the official entry. Partial patches merge objects by field and replace arrays. A full pin supplies its own distribution. Local entries created with `--argv` use an empty distribution and supply their launcher through `x-taube.argv`. Taube-specific fields go under `x-taube`.

```json
[
  { "id": "codex-acp", "x-taube": { "profiles": ["codex-work", "codex"] } },
  {
    "id": "private-acp",
    "name": "Private ACP",
    "version": "1.0.0",
    "description": "Internal ACP adapter",
    "license_url": "https://example.com/license",
    "distribution": { "npx": { "package": "@example/private-acp@1.0.0" } },
    "x-taube": {
      "aliases": ["private"],
      "argv": ["/absolute/path/to/private-acp", "--stdio"]
    }
  }
]
```

Use a literal argument array for `x-taube.argv`. Its first entry must be an absolute executable path or a command on `PATH`. The short names `codex`, `claude` and `grok` are registry aliases. An overlay entry ID cannot match an alias. An exact `config.json` agent ID can shadow an alias. A configured `argv` takes precedence over worktree launcher profiles. Taube reserves `codex`, `claude`, `grok` and `grok-build` in user launcher settings. Invalid overlay entries with a valid ID show a `configError` in `taube surfaces`. If an overlay entry tries to use a reserved alias such as `codex`, the working surface shows the diagnostic in `overlayError`. File-level errors and entries without a usable ID appear in `registryWarning`.

Installed adapters appear in `taube surfaces`. Browse `taube surfaces --registry` for registry IDs. The usage errors for `taube adapters`, `taube adapters list` and `taube registry` point to both commands.

Run `taube registry add ID` to pin the current catalog entry in the user overlay and include it in local listings. Repeat it to refresh the pin. Run `taube registry remove ID` to remove a pin or local entry, including pins saved in older receipts. Any installed launcher stays active. `taube adapters add` accepts the same arguments as `taube registry add`.

When you pin a partial entry, Taube saves its distribution overrides under `x-taube.pinOverrides`. On refresh, Taube applies overrides to matching catalog distributions and platforms. A complete override can also supply its own distribution or platform. If a partial override needs a missing catalog entry, Taube keeps it for future refreshes. If all saved distribution overrides are inactive, Taube uses the catalog version.

A configured `x-taube.argv` supplies the launcher. Otherwise Taube checks `.acpxrc.json` in the working directory, then an install receipt, PATH and off-PATH user directories, then the registry distribution.

When no local launcher is available for an npm distribution, the first dispatch, auth check or model probe runs npm and writes a receipt under `~/.taube/adapters/ID`. Later launches execute the installed bin directly from the version directory. The install prints a short progress line on stderr. On Windows Taube uses `npx --yes --package SPEC -- BIN` with the registry arguments. For Python distributions Taube uses `uvx --from NAME==VERSION TOOL` with the registry arguments and requires uvx on PATH. Binary-only distributions require an explicit `taube install ID binary`.

If Taube cannot resolve a launcher, dispatch exits with an error before writing a session record. A launcher that resolves and then fails to spawn can leave a failed record.

Dispatch starts the installed adapter immediately. After startup, Taube checks for an update in the background at most once per target per day. A newer binary needs a matching archive SHA-256. An npm package needs matching npm registry integrity. A failed update leaves the current installation active. The next dispatch after a successful update uses the new version. Taube keeps old directories used by running or resumable sessions and removes unused versions during update checks. For an npx launcher, Taube only records the version check.

Run `taube install --update ID` to check immediately, or `taube install --update` to check all installed adapters. A catalog pin from `taube registry add ID` disables both updates. Repeat `taube registry add ID` to refresh the pin. Run `taube install ID npx` or `taube install ID binary` to install its selected distribution.

New session records store their resolved launcher so follow-ups continue with the same command and arguments after an update. Records without a launcher use the current target resolution. Taube keeps the historical `codex`, `claude` and `grok` IDs in records and auth caches.

`surfaces`, `surfaces --registry`, `registry add ID`, and `install` read the official index when they need it. Taube refreshes it if the local `registry-v1.json` cache is missing or at least an hour old. A failed refresh produces a warning and uses the stale cache if available. The warning includes a recognized fetch error code when available. The next refresh can run after five minutes. With `TAUBE_OFFLINE=1`, `surfaces` and `install` can resolve bundled targets even with an empty registry cache. Installing an npm package can still require network access. Dispatch and session follow-ups use cached entries at any age and fill missing IDs from the bundled snapshot without contacting the registry.

Taube detects registry launchers on PATH by the platform binary command, the npm package's default bin, or the uvx package's console script. After PATH, Taube checks `~/.<bin>/bin/<bin>` and `~/.local/bin/<bin>`, with an `.exe` suffix on Windows, followed by any absolute or `~/`-prefixed executable paths in `x-taube.paths`. These discoveries use `launcher.source: "path"` and `launcher.verified: false`. A standalone executable matched by its npm bin name is also unverified. If a PATH candidate fails ACP initialization, the error includes the path and the relevant `argv` override settings.

See [Surface discovery](discovery-notes.md#registry-and-installation) for shared executables, retired entries, prerequisite commands, and the `detectedFrom` field.

The bundled npm bin maps come from the snapshot's pinned npm manifests and refresh with `bun run registry:snapshot`. When listing, Taube fetches missing maps with a short deadline and keeps successful results by exact `package@version` in `cache/npm-bins.json` under the Taube home. Dispatch reads bundled or cached maps and local install metadata. When an exact map is missing, Taube can verify an npm install using its local manifest and uses the newest known bin map for standalone discovery.

Each target includes an `availability` value. After an update check, `lastUpdateCheckAt` gives the time of the last attempt and `latestVersion` gives the last version found. Both fields are absent before the first check. If a check fails, `lastUpdateError` contains its timestamp (`at`) and error message (`message`). The next foreground dispatch of that target prints the hint once on stderr, including after a detached dispatch, unless a terminal or `taube install --update` already showed the failure. The error stays visible in `surfaces` until a check succeeds. `registryVersion` is the current registry entry's version. `updateAvailable` gives the registry version when it is newer than the receipt. `installedVersion` appears when Taube knows the local version, for example from an npm manifest, a Python wheel or an install receipt.

| Availability | Meaning |
| --- | --- |
| `installed` | Taube selected a local launcher. An explicit worktree override can name a missing executable. |
| `npx` or `uvx` | The necessary tool is on PATH. Taube uses npm on Linux and macOS, npx on Windows, and uvx for Python packages. |
| `install-required` | An adapter or its runner needs to be installed or configured. |
| `unsupported-platform` | The entry has no distribution for this platform. |

`launcher.source` is `managed` for a materialized npm install, `registry-install` for an explicit install, `path` for a detected executable, `npx` or `uvx` for runner launches, `worktree-override` or `user-config` for configured commands, and `unavailable` when no launcher has resolved.

For the effective launch method and native mode IDs, see [Surface discovery](discovery-notes.md). Each `surfaces` entry includes the target ID, launcher profile, and launcher command. `launcher.onPath` reports whether that executable is on `PATH`. With `--models`, `effortOption` names the discovered effort setting when available, and `effortIds` lists its advertised values. Taube checks model IDs and effort values against the options the adapter advertises for the session. Trust `reportedModel` for the concrete ID that produced the last attempted turn. For example, Claude Agent ACP 0.115.0 confirmed the option `opus` and reported `claude-opus-5-5` in usage metadata. For display, use `reportedModel ?? selection.confirmed.model ?? selection.requested.model`. Effort has no reported counterpart.

Foreground dispatch JSON, terminal session records and wait entries include `reportedModelSource`. A single distinct ID gives `adapter` and `reportedModel`. Missing evidence gives `unavailable`. Conflicting IDs give `ambiguous` and `reportedModels` with the first eight distinct IDs. Compare concrete models only when the source is `adapter`. Older terminal records derive their source from the presence of `reportedModel`. Running records omit the source. Failed and interrupted turns retain model evidence, so check `status` for success. `sessions turns` retains each turn’s single reported ID when available.

If an adapter receipt is malformed, the target entry reports `launcher.source` as `"unavailable"` and includes `configError` with a diagnostic such as `Invalid adapter registration for example-acp.` The listing still exits with code 0. With `--models`, the affected entry also includes `modelIds: null` and the same diagnostic in `modelError`.

To see which models each target advertises for a workspace, run:

```sh
npx @losoft/taube surfaces --models --cwd "$PWD"
```

With `--models`, Taube resolves the same launcher as dispatch, including first-use installation, and opens an ACP session to read its model options. To probe a single target, use `taube surfaces ID --models`. Model probes send no prompt and create no Taube dispatch record. Each adapter has up to 15 seconds after launcher resolution to report its models. The working directory and launcher overrides follow the same rules as `dispatch`. Copy an ID from the target’s `modelIds` array into `dispatch <target> --model ID`. An empty array means the adapter advertised an empty list. If `modelIds` is `null`, check `modelError` for the reason. If the adapter exits before the session opens, `modelError` can show its exit status or signal. The other targets still return their results.

## Test with a local ACP adapter

`@losoft/taube` installs the `taube-test-acp` executable. It reads ACP from stdin and writes ACP to stdout. It sends diagnostics to stderr. It uses no model, credentials, or network.

Run the dispatch examples from a coding agent that Taube detects. In a standalone terminal, [supply a caller identity](#identify-the-calling-conversation).

```sh
taube registry add local-echo --argv "$(command -v taube-test-acp)"
taube dispatch local-echo --prompt 'Hello'
```

By default, the reply is `test-acp: Hello`. The adapter joins prompt text blocks with newlines and ignores other blocks.

Save a scenario as a local JSON file and pass its path with `--scenario`.

```json
{
  "steps": [
    { "prompt": "Hello", "text": "Hi" },
    { "prompt": "Stream", "chunks": ["one", " two"], "delayMs": 50 },
    { "prompt": "Fail", "error": { "code": -32099, "message": "Scripted failure" } }
  ]
}
```

```sh
taube registry add local-script --argv "$(command -v taube-test-acp)" --scenario "$PWD/scenario.json"
taube dispatch local-script --prompt 'Hello'
```

Each ACP session starts at the first step. Each step matches the full prompt text. A mismatch or an extra prompt returns an ACP invalid-parameters error and leaves the step index unchanged. Each step uses one of `text`, `chunks`, or `error`. Text and chunks end the turn normally. The optional integer `delayMs` waits 0 to 10,000 milliseconds before the reply or error. Cancellation ends an active turn and consumes its matched step.

Two optional step fields help to test interrupts. With `"permission": true`, the step first asks the client for permission to fetch a URL. An `allow` answer continues the step; any other answer ends the turn as cancelled. `onCancel` sets how the step reacts to `session/cancel`: `cancelled` (the default) ends the turn as cancelled, `ignore` keeps the step running until its reply, and `error` fails the prompt with JSON-RPC error `-32800`.

Unknown properties in the scenario, a step, or a step's `error` object are rejected.

Sessions live in memory. Each new Taube dispatch starts a fresh session. Use an ACP client to send several prompts to the same session.

For an in-process ACP test, import `createTestAgent` from `@losoft/taube/test-acp`. Pass a scenario to the factory or omit it for echo. The factory returns an SDK agent for one connection. Call `.connect(...)` to start it.

## Authentication and permissions

`taube surfaces` reads the last known `authenticated` value and its UTC timestamp, `checkedAt`. A new target starts with `authenticated: false` and `checkedAt: null`, meaning it still needs a check. To refresh one target explicitly, run:

```sh
npx @losoft/taube auth check codex
```

Replace `codex` with any target Taube can dispatch to, such as `claude`. The check launches any resolvable target as dispatch would from the current directory. It uses `auth/status` when advertised and waits up to 5 seconds for a status update if the reply is unknown. If the capability is absent or the status stays unknown, it tries opening an ACP session with no MCP servers. The check never sends a prompt.

The JSON result includes `target`, `authenticated`, `state`, `method`, and `checkedAt`. The check exits 0 for `authenticated` or `not_required`, and 1 for `unauthenticated`. If a session opens and login remains unverified, Taube reports `authenticated: null` and `state: "unknown"`, prints a note on stderr, and exits 0. `surfaces` shows the last observed value and timestamp.

The ACP probe has a 30-second deadline after launcher resolution. On timeout or another check error, Taube reports the reason on stderr, exits 1, and preserves the previous result.

A completed dispatch turn also records `authenticated: true` and refreshes the timestamp. If the adapter returns ACP error `-32000` (authentication required), Taube records `false`. To sign in, use the target CLI.

The resolved registry entry’s `x-taube.envFromPath` maps environment variable names to executable names. Before launching the adapter, Taube fills an unset variable if it finds the executable on `PATH`. The bundled Codex entry uses this hook to set `CODEX_PATH` from `codex`. The bundled Pi entry uses it to set `PI_ACP_PI_COMMAND` from `pi`.

By default, Taube cancels ACP permission requests and fails the dispatch. For a tool permission failure, foreground JSON and the saved record include `failure.code: "permission_required"` and the available tool action or kind. When the adapter supplies a valid tool name, the failure also includes `failure.toolName` (for example, `Bash`). Taube never derives this name from the command or title. A detached worker exposes the same fields through `sessions wait`. For an authorized editing task, pass `--accept-edits` to request the adapter’s advertised `acceptEdits` mode. Taube launches the adapter and opens an ACP session to check the available modes. If the adapter does not advertise `acceptEdits`, the run fails with `mode_unavailable` before sending the prompt. If the adapter cannot confirm the mode switch, the run fails with `mode_unconfirmed`. With `--detach`, the CLI can exit 0 with a registration receipt before the worker checks the mode. Use `sessions wait` to see the run’s outcome. The target controls permissions for its built-in tools. The calling host's Auto mode does not apply to the target. The calling host still controls access to the provider and local session files. Taube supplies no ACP file or terminal operations.

### Allow a tool or command up front

Prefer a narrow command such as `--allow 'execute:node --test test/api.test.js'`. The broader `node --test*` also matches `node --test --require=extra.js`. Quote the pattern so your shell passes the asterisk to Taube. Each `*` matches any characters and the pattern must cover the whole command. Commands containing a newline, semicolon, ampersand, pipe, angle bracket, dollar sign, backtick or parenthesis cannot match a command pattern. For an argument array, Taube requires nonempty words without whitespace or control characters and joins them with single spaces.

The request must report an absolute directory inside the session directory. Taube resolves symlinks in both directories before checking containment. If either path cannot be resolved, the command pattern does not match. Claude Bash can omit the directory and supply a timeout or description. In that case Taube assumes the session directory. It cannot verify the shell’s actual directory after an earlier `cd`. Background and sandbox-override inputs prevent a command match.

Taube remembers open tool identities across queued messages. A completed or failed tool frees its slot. If a new tool needs a slot while 1000 identities are open, only identities already tracked remain eligible for command patterns for the rest of the run. Bare kind allowances still apply.

Accepted kinds are `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode` and `other`. A bare kind such as `--allow edit` grants the entire ACP tool kind without a path check. During a prompt, Taube selects the first offered `allow_once` for a match and records the matching allowance in the permission event. All other requests follow the effective permission mode. The adapter’s `--accept-edits` setting grants no Taube allowance.

A new run inherits the source record’s `allowances` list. Supplying any `--allow` options replaces that list for the new run. A queued message can repeat the running session’s list in the same order.

### Answer a live permission request

If its policy permits delegation of permission decisions, the calling harness can select `--permission-mode caller`. The harness applies that policy to each request and obtains any required user consent. Taube reads no host approval setting. If the summary gives too little detail for a decision, cancel the request.

Taube saves the effective mode as `permissionMode` in each run’s session record. Follow-ups with `dispatch --session`, `dispatch --alias`, `sessions resume`, and `sessions continue` inherit the source run’s mode. Older records without the field default to `deny`. To override the mode for the new run, pass `--permission-mode caller` or `--permission-mode deny`. A queued message for a running session uses its current mode, and a conflicting override is rejected.

```sh
taube dispatch codex --detach --permission-mode caller --prompt "Review the sample project."
taube sessions permissions "$session_id" --wait
```

A foreground dispatch prints `taube sessions permissions ID` to stderr once per pending request. Treat the printed command as shorthand. Reuse the original Taube home, caller host, conversation ID and dispatcher for each permission command. Repeat any explicit dispatcher or caller flags from dispatch. The local OS account controls access to the channel credentials. In JSON mode, stdout still carries a single result.

For a detached dispatch, use the Taube `sessionId` from the registration receipt. Watch for `permissionPending: true` with `taube sessions watch --id ID` or poll with `taube sessions permissions ID --wait`.

While a request awaits a decision, the `sessions list`, `sessions watch` and `sessions turns` views show `permissionPending: true`. When no requests remain, Taube omits the field.

Without `--wait`, the list returns immediately. With `--wait`, it returns a pending request list or an empty list after 15 seconds. Each entry contains an opaque `requestId`, the offered option IDs and kinds, `toolTitle`, `toolKind`, and a human-readable `description`. The description includes the tool title and kind, then the command and directory for shell requests, paths for edits, deletes, and moves, the URL for fetches, or a sanitized input summary when structured details are unavailable. Additional shell inputs, including sandbox overrides, appear on an `Input:` line. Unrecognized kinds use `other`. The summary escapes terminal control characters. It redacts values under credential-like field names and values of credential-like long options, either in a `--token=…` string or as the list item after `--token`. Short options such as `-p` and options inside a longer string stay as they are. For a non-empty array of string arguments, the Command line joins arguments with spaces and uses POSIX single quotes where needed. It redacts credential-like long options before quoting. Array commands are display-only, so `--include-action` omits the action and the relay cannot grant them. Empty arrays and arrays with non-string elements use the input summary. The caller sees the exact string command and URL: a secret inside them, such as an `Authorization: Bearer …` header, `--token=…`, `password=…`, or a `?token=…` query parameter, appears unredacted in the description, and the tool title can carry the same text. The caller needs the exact command to decide on the grant. `--include-action` returns it in `action.command`, complete unless `action.truncated` is `true`. Oversized details carry a `[truncated]` marker. If Taube cannot identify a subject, it cancels the request and fails the dispatch with `permission_required`.

A caller can add `--include-action` to receive `action.command` and `action.cwd` for supported Codex and Claude shell requests. A Bash action requires an explicit working directory. Claude Bash requests that omit it remain visible with an unknown directory. They can also include `action.title` and `action.description`. Taube applies the Bash input rules if the resolved entry carries the `claude-shell-input` quirk or the adapter’s ACP `agentInfo.name` matches an overlay entry’s `agentInfoNames` for that quirk. A long command ends in ` [truncated]` and has `action.truncated: true`. For supported edit requests, `action.paths` lists up to eight sanitized paths from ACP locations or the file input. Long paths carry the same marker, and `action.pathsOmitted: true` indicates additional paths. These live details stay in the worker until the request ends and are omitted from turn history. The caller receives edit paths without file contents or diffs.

Submit the ID of the specific option authorized by the caller. An adapter that offers `allow_once` requires an explicit selection. A reject option also goes back to ACP as the selected ID. To return ACP cancellation, use the second command instead.

```sh
taube sessions permission "$session_id" "$request_id" --option "$option_id"
taube sessions permission "$session_id" "$request_id" --cancel
```

Taube supports ACP’s once and always options for both allow and reject. A request can offer up to 12 unique option IDs. Each ID must start with an ASCII letter or digit. The remaining characters can also include dots, colons, underscores and hyphens. The maximum length is 96 characters. Taube cancels unsupported requests.

A successful decision prints `{"accepted":true}`. Each request accepts one decision and expires after 60 seconds. Its pending-list entry includes `expiresAt`, the UTC expiry time in ISO 8601 format. Using `--cancel` or letting the request expire fails the dispatch with `permission_required`. If the caller gets no receipt, delivery is uncertain. Check the pending list and dispatch status before acting again.

If the caller selects a `reject_once` or `reject_always` option and the adapter ends that turn with `cancelled`, Taube records `failed` with exit code 1, `failure.code: "permission_rejected"`, and any available `failure.toolKind`, `failure.toolTitle`, and `failure.toolName`. If the adapter continues the turn, it can finish normally. An explicit `taube sessions stop` records `interrupted` with exit code 130.

The runner keeps pending requests in memory. An aborted or finished dispatch cannot accept a decision. Older runners and dispatches in deny mode have no permission channel.

If a permission descriptor remains after the worker stops, Taube reports that the worker is no longer running when it can confirm this.

Permission commands report invalid session IDs and unavailable channels. They also report unknown or expired requests and options the request did not offer.

If the permission channel is unavailable, `taube sessions permissions ID --report-finished` checks the job record. Taube prints `{"finished":true}` for a finished job in the same caller and dispatcher scope. Claude Code uses this result to tell you the job is finished.

#### Review a delegated permission in Claude Code

Use the native Taube plugin in the Claude Code terminal. This workflow uses terminal mods tested with Claude Code 2.1.335. Start an authorized job in caller mode.

```sh
taube dispatch TARGET --detach --permission-mode caller --prompt "…"
```

Enter `/taube-permissions SESSION_ID` with the ID from the registration receipt. If you set a custom dispatcher, enter its ID after the session ID. Run both commands in the same calling conversation. They need the same Taube home and a compatible `taube` executable on PATH.

Run the slash command again for the next request. Closing the pane leaves the request pending. The worker refuses late decisions after the request expires or the job stops.

Codex exposes input and elicitation requests to its app-server client. Grok Build renders question and MCP elicitation cards. Their Taube plugins and the standalone skills document the CLI workflow. A custom caller can poll and submit decisions with the CLI under its own host policy.

The plugin runs the permission commands through Claude Code’s Bash tool. It polls `taube sessions permissions` about every 15 seconds and sends each decision with `taube sessions permission`. Without an allow rule, Claude Code asks for approval on every poll. Add both rules to the calling session’s Claude Code settings, for example `.claude/settings.json` in the project. The same applies when a Claude Code session runs these commands itself.

```json
{
  "permissions": {
    "allow": [
      "Bash(taube sessions permissions *)",
      "Bash(taube sessions permission *)"
    ]
  }
}
```

The first rule covers the poll and the second covers the answer. They allow the Taube commands only. A grant through the pane still needs the caller’s Bash policy to allow the delegated command and Claude to authorize `mcp__taube__grant_once`. With the second rule, the calling session can also send a decision from its own Bash tool without a prompt.

The pane shows the request description. For a shell grant, it requires the complete command and its directory. The plugin can grant Codex shell requests. The current Claude adapter omits the directory for Bash requests. You can refuse or cancel those in the pane or answer them through the CLI.

In manual or accept-edits mode, the pane shows the option IDs. Select an offered one-time grant or refuse the request. In Auto mode, a Bash denial refuses the request. An unresolved check opens the pane. An allow can proceed directly when there is exactly one offered one-time grant. Other modes refuse grants.

Claude checks its Bash policy against the exact command without executing it. For example, your policy can allow a specific `git push` and deny `gh pr create` in the same directory. The check consults rules and mod checks. Classic PreToolUse hooks and the Auto classifier run on the delegated grant tool when called for by the host. The plugin refuses a grant if a classic PreToolUse or PermissionRequest hook in the effective settings could match Bash. Policies supplied elsewhere at execution time need to cover the delegated grant tool.

Each grant also needs `mcp__taube__grant_once` authorization for that command, directory, session, request and option. Claude can deny this tool after you select an option. The plugin checks Bash policy again after the grant tool returns. Each grant authorizes one ACP operation.

The delegated shell’s absolute working directory must match the calling Claude session’s current directory. Claude’s native Bash policy check has no directory override. A separate Git worktree or subdirectory receives a refusal even if the caller allows the exact command. Start the caller in the delegated shell directory to use this relay there.

This handoff requires an ACP permission request. A question in the child’s assistant text is part of the conversation. GitHub sign-in and repository permissions are separate requirements for external writes.

After a caller-mode run fails with `permission_required`, use `taube sessions continue SESSION_ID` if the adapter supports loading that run. Review any requests against the new run’s ID.

## Configured targets

Register a local launcher with an absolute executable path or an executable in an absolute directory on PATH.

```sh
taube registry add lab --argv /path/to/adapter --stdio
```

Each word after the executable is passed as one literal argument, including empty strings. Use absolute paths for adapter scripts. Taube starts the adapter in the dispatch working directory. To remove the overlay entry, run `taube registry remove lab`.

The first registry add or remove copies eligible `config.json` entries from `agents[ID].argv` into `registry.json`. Existing overlay entries take precedence. Legacy IDs that collide with aliases stay readable from `config.json`. Taube keeps `config.json` and `adapters/ID/active.json` where older versions expect them. Removing a migrated overlay entry exposes the original config entry as a fallback.

`taube surfaces ID --models` queries the configured adapter and returns its model IDs, mode IDs, effort selector and values, session configuration options, initialization capabilities and command names from ACP session updates. When the initial response arrives before the command list, the probe waits up to another 250 ms for that notification. An empty array records an explicitly empty catalog. A missing or null field means the value was unavailable. ACP request errors include the adapter's error code and message.

A scoped resume uses the recorded launcher, even after an adapter update. For a record without a saved launcher, Taube resolves the target using the current configuration. The adapter loads the conversation through its advertised `session/load` or `session/resume` method.

## Local launcher override

For registry targets, Taube reads `.acpxrc.json` directly in the working directory set by `--cwd`. The first matching key in `agents` supplies the launcher. Taube checks the typed ID, then each `x-taube.profiles` key in order, then the registry ID. Agents with configured `argv` use that launcher. The first array item is the executable. The remaining items are arguments. Taube starts the executable directly, with no shell expansion.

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

Taube sends the prompt as one ACP text block in `session/prompt`. For example, `taube dispatch claude --prompt-file task.md` and `taube dispatch claude < task.md` both send the full file contents. Taube preserves line breaks and sends text only. `--prompt` accepts a short instruction directly. By default, Taube streams the target’s answer to stdout. The caller’s shell tool determines when the caller sees that output.

Taube writes its own notices and errors to stderr and buffers adapter stderr separately. If the adapter exits abnormally or the ACP exchange fails, a foreground dispatch can print the last 8 KiB of adapter stderr. Taube discards the buffer when it denies a permission request or interrupts the dispatch. An auth check prints buffered adapter stderr on probe failure. Set `TAUBE_DEBUG=1` to stream adapter stderr live during foreground dispatch and auth checks.

```sh
taube dispatch claude --prompt 'List the changed files.' --output json
```

With `--output json`, stdout contains one JSON object when the dispatch ends. For a registered run it includes `target`, `sessionId` (the Taube ID), `acpSessionId`, `status`, `exitCode`, `text`, `error`, `requestId`, and `selection`. Unnamed dispatches omit `requestId`. `text` contains the assistant’s streamed text. A completed run can also include `finalResponse`, the final assistant message. A failed or interrupted dispatch can include partial text. IDs are null until assigned, and `error` is null on success.

A caller error before registration returns `sessionId: null`, `status: "failed"`, `exitCode: 1`, empty `text`, an `error` message and an `errorCode` (see [caller errors](#identify-the-calling-conversation)). A CLI usage error, such as an unknown target or output format, is reported on stderr before a dispatch starts.

Some adapters put provider errors in the answer and report a complete turn.

| Status | Meaning |
| --- | --- |
| `0` | The command succeeded. For `dispatch`, the adapter reported `end_turn`. |
| `1` | Taube rejected the request, the dispatch failed with `permission_required` or `permission_rejected`, or the adapter stopped early, for example at the token limit. |
| `2` | `sessions send --interrupt` ended in a forced stop. See [Interrupt the running turn](#interrupt-the-running-turn). |
| `130` | The dispatch was stopped by `sessions stop` or `SIGINT`, or the adapter cancelled the turn on its own. |
| Other nonzero status | An adapter exited with an error or the process received another signal. Taube reports signal exits as `128` plus the signal number. |

If an initialized adapter exits with a nonzero status, Taube returns that exit code and keeps any dispatch failure message. If the adapter only disconnects, Taube reports its exit status in the message. If the adapter exits with a nonzero status after its prompt response ended the turn, the dispatch stays `completed` with exit code 0 and Taube writes a warning to stderr. Permission failures keep their own exit code and details.

If Taube reports an empty instruction, send a non-empty brief on stdin. If the adapter rejects a model or effort value, select a value it advertises. If a launcher fails to start, check `PATH` and the local launcher override. For a missing Codex or Claude adapter, run `taube install codex npx` or `taube install claude npx`.

## Remote hosts

Configure a destination with `taube config set hosts.build-a '{"ssh":"pi5","description":"Linux build","labels":["linux"],"maxSessions":4,"command":["taube"]}'`.
Only `ssh` is required. Names accept 1–64 ASCII letters, digits, underscores and hyphens, beginning with a letter or digit. Taube reserves `local` and `auto`. The command defaults to `["taube"]`.

Taube passes the destination to OpenSSH unchanged. Set up key login and trusted host keys first. For example, use `ssh-copy-id pi5`. Use `ssh-agent` for passphrase keys. A `Host` alias in `~/.ssh/config` can set User, Port, IdentityFile and ProxyJump. Set `BatchMode yes` and trust the host key for **each jump host**. An authentication denial produces `auth_required`, and an unknown host key produces `host_key_unknown`.

For a key with a passphrase, a password-only host or a new host key, run `taube hosts connect NAME` in a terminal. OpenSSH asks for what it needs once, even when your SSH config sets `BatchMode yes`, and opens a master connection on Taube's control socket. Probes, dispatches and `sessions` commands reuse it in batch mode until it has been idle for `--persist`: `8h` by default, any nonzero OpenSSH time such as `30m` or `1d`, or `forever` for no idle limit. The connection sends keepalives every 30 seconds and closes after about 90 seconds without an answer. It does not survive a reboot, a suspended machine or a lost network; run `connect` again then. `taube hosts disconnect NAME` lets running commands finish and then closes the connection; `--force` closes it at once. With `--json`, both print `{"host","status"}`, where status is `connected`, `already_connected`, `disconnected` or `not_connected`. For access that lasts across reboots, load the key into an SSH agent (`ssh-add`, or `AddKeysToAgent yes` with a desktop or password-manager agent). A password cannot be kept in an agent; switch such a host to key login with `ssh-copy-id`.

Run `taube hosts --json` for local and configured hosts. Each entry reports reachability, host protocol compatibility, cached adapter authentication, load per core, free memory and disk, repositories, and global and per-target capacity. Probes run in parallel with a three-second deadline. Results are cached for five seconds. A null slot limit means unlimited. Use `targetPools[TARGET]` to find the corresponding entry in `targetSlots`. On the receiver, `taube host-info --json` returns the protocol version and status. A missing auth observation gives `authenticated: null`.

```sh
taube dispatch codex --host auto --host-label linux --host-wait-ms 5000 \
  --repo git@example.org:team/project.git --ref main --prompt-file task.md --detach
taube sessions wait ID --host build-a --include-result
taube sessions watch --host build-a --id ID
taube surfaces --host build-a
```

Omit `--host` for local execution. Choose a fixed host by name or use `auto` to select a reachable, compatible host with a signed-in adapter. `auto` skips an adapter whose cached `authenticated` value is not `true`. On a new host, run `taube auth check TARGET` there. Only an `authenticated` or `not_required` result sets `true`. If the check returns `unknown` (`authenticated: null`), finish one successful dispatch with `--host NAME` first; a completed turn sets the flag. `--host-label` and `--host-wait-ms` require `--host auto`. Without a label, `auto` also considers the local host. Every repeated label must match. Placement reserves capacity in both global and target pools, ranks unlimited capacity first, then free slots, free memory and host name. A full pool fails immediately unless you set `--host-wait-ms`. The receiver enforces its own queue. If both global limits are set, they must agree.

Remote dispatch requires an effective permission mode of `deny`. This also applies to `--host auto` when it picks the local host. If your configured default is `caller`, pass `--permission-mode deny`. The invoking host supplies dispatch defaults. The adapter resolves model and mode in its execution directory.

When you pass `--repo URL --ref REF`, each run gets a worktree from the receiver's bare repository for the URL. When the run completes, Taube pushes its branch. Pass only committed, fetchable refs. Configure Git credentials on the receiver for fetch and push. A rejected push fails the run. `--repo` and `--ref` go together and replace `--cwd` and `--worktree`. Without them, Taube creates no worktree from a URL and pushes nothing. The receiver then resolves `--cwd` and `--worktree` on its own file system. A run with neither `--cwd` nor `--worktree` starts in the SSH login directory, usually the remote home. `--worktree` without `--cwd` starts the run in a new worktree of the repository in that directory.

Placement chooses a host for one target, which it reads from the positional argument. A group names its targets with `--target` and has no positional target, so `--host auto` finds no host for it and fails with `No eligible host has free global and target slots.`, even when hosts have free slots. A group runs all members on one named host: `--detach --group NAME --target A --target B --host HOST`. To spread several jobs over hosts, start each job as its own dispatch with a positional target, `--host auto` and a distinct `--request-id`. Create a fresh dispatcher ID for each batch and pass it with `--dispatcher` to every command of that batch, so the wait finds the jobs when Taube cannot detect the calling conversation. Request IDs are unique per dispatcher: a reused dispatcher ID rejects the new launches as duplicates, and its wait returns the earlier batch's jobs. Keep the `host` of each receipt and wait once per host:

```sh
batch="batch-$(date +%Y%m%d-%H%M%S)-$$"
taube dispatch codex --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id api --prompt-file api.md
taube dispatch claude --host auto --repo URL --ref main --dispatcher "$batch" --detach --request-id tests --prompt-file tests.md
# Both receipts named build-a; wait separately for jobs on other hosts.
taube sessions wait --request-id api --request-id tests --host build-a --dispatcher "$batch" --include-result
```

Use the host from the receipt for subsequent `sessions` commands, including send, stop, turns, wait and permission handling. The receiver owns the records. The session key is `(host ?? "local", id)`. Turn snapshots and deltas carry the host, as does the queue pool. Run a separate watch for each host.

For a foreground SSH dispatch, `--result-file PATH` saves the latest turn on the invoking machine. For a detached run or group, collect the answer with `taube sessions wait ID --host NAME --result-file PATH` or `taube sessions wait --group GROUP --host NAME --result-dir DIR`. Detached SSH dispatch rejects result paths because its registration receipt arrives before the answer. Wait resolves relative paths in the caller’s working directory and uses the same filenames and atomic writes as a local wait. The remote session record describes the receiver’s own files.

[Installation](installation.md)
