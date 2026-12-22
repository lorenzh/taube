# Parallel jobs and groups

Start several dispatches in the background, wait for them and collect their answers. A group sends one brief to several targets.

## Coordinate parallel dispatches

Give each job a request ID before launching it. A name stays reserved while its session record exists, including after the job finishes. Named dispatches require a local session store with hard-link support. Run the following dispatches from a caller Taube can detect. Use the same dispatcher for the dispatches and wait.

Tell the dispatched agent to finish its work and collect its background results before ending its turn. Taube provides no automatic wake-up when an internal job finishes. On Linux, Taube terminates background processes that retain the run marker when the dispatch finishes or stops.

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

### Isolate a job in a local worktree

From a Git checkout, choose a new name and an existing commit. Omit `--worktree-base` to start at the current HEAD.

```sh
taube dispatch codex --detach --worktree migration --worktree-base main --prompt 'Draft the migration.'
taube sessions wait "$ID" --exact --include-result
```

Use the receipt’s `sessionId` for `ID`. Taube creates `.worktrees/migration` on branch `taube/migration` and preserves the relative subdirectory of `--cwd`. Check `worktree.base` for the resolved commit. Uncommitted changes stay in the source checkout. `dirtyAtStart` is true only when that checkout was dirty **and** the base resolved to its HEAD, even if named by another ref. A different commit gives false even for a dirty source. See [repository and base errors](troubleshooting.md#dispatch-cannot-create-a-worktree).

The receipt starts with `changes: null`. Inspect `worktree.changes` after each turn and at completion for file, line and commit counts. On `changesError` the previous counts can be stale. Follow-ups reuse the checkout and start a new sample sequence.

#### Prepare a fresh worktree

Review the setup command and obtain consent before running it. It runs with your account’s rights even under `deny`. For example, use a trusted executable installed outside the checkout.

```sh
taube config set setupProfiles.prepare '{"argv":["/opt/bin/prepare-project"],"timeoutMs":300000,"env":{"CI":"1"}}'
taube dispatch codex --worktree --setup prepare --prompt 'Check the prepared project.'
```

Setup runs once after admission and before the adapter starts, with a filtered PATH and the configured environment. On failure check `setup` and `setup-logs/SESSION_ID.log` in the Taube home. Follow-ups retain the setup record.

### Send the same brief to a group

```sh
taube dispatch --detach --group compare --prompt-file brief.md --worktree \
  --target 'codex,model=MODEL,effort=high,label=first' \
  --target 'claude,model=MODEL,effort=high,label=second' --result-dir answers
taube sessions wait --group compare --include-result
```

Replace each model and effort with values supported by its target. Supply at least two quoted `--target TARGET[,model=ID][,effort=LEVEL][,label=NAME]` options and `--detach`. Values may contain equals signs. Commas delimit fields. Each participant gets the same prompt, including when you supply it on stdin. Positional targets and top-level `--model`, `--effort`, `--session`, `--alias` and `--request-id` belong to single dispatches.

Group names are unique per dispatcher. Omit `--group` to generate `g-<8 hex>`. Group names and labels start with an ASCII letter or digit and permit up to 64 letters, digits, underscores and hyphens. Labels default to `<one-based index>-<target>` and must be unique ignoring case. Choose another label for `lock` or an overlong default. Each member gets request ID `<group>.<label>`. The receipt gives the group name and one indexed participant per worker. All workers register before any adapter starts. Each takes its own queue slots as capacity permits. A registration failure keeps the name reserved and stops the entire launch.

Use `sessions list --group NAME` and `sessions stop --group NAME` to select the roots. Use the original dispatcher for lookups. A `sessions wait --group NAME` follows continuations unless you pass `--exact`. It returns members in index order and counts completed, failed and interrupted members. Exit 0 means the results were delivered, including failures. A timeout exits 1 with pending labels on stderr and empty stdout. Use `--any` for partial results. A missing registration has a `registrationError` and no turn. Compare concrete model IDs only when `reportedModelSource` is `adapter`. Use `--result-dir DIR` to save one answer per recorded turn-bearing member.

Use `--group` only once per command. To wait for several groups, run a separate `sessions wait --group NAME` for each one. To wait for selected members across groups, repeat `--request-id` with their member IDs in one call.

```sh
taube sessions wait --request-id compare.first --request-id review.second --include-result
```

For write-capable permissions, including `--accept-edits`, `--permission-mode caller` and allowances beyond read, search, think or fetch, pass `--worktree` or explicitly opt into concurrent writes with `--shared-cwd`. A bare `--worktree` creates one branch and directory per member from the same base. Receipts show `changes: null`; wait entries report sampled changes. Inspect pending permission requests with `sessions permissions --group NAME --wait` and answer through `sessions permission` using the listed session ID.

Review each member’s branch before merging or [removing its worktree](#prune-sessions-and-workflows).

### Inspect a running job

```sh
taube sessions list --status queued
taube sessions list --status running --output text
taube sessions watch --id "$ID"
taube sessions watch --id "$ID" --status finished --once
```

Use JSON (the default) for automation. Continuous watch starts with a snapshot and follows the selected run to completion. The last command waits silently for one terminal event or returns immediately if the run has finished. Check `status` and `exitCode` on the record. `finished` includes completed, failed and interrupted jobs. For an empty list, check [scope counts](concepts.md#read-sessions-by-caller).

- `lastActivityAt` gives the latest UTC time of agent text, tool activity or a permission event in this run. Activity-only updates can be grouped over five seconds and never wake `--once`. A resumed run starts without a timestamp.
- `contextWindow.used` and `size` measure tokens. Optional `contextWindow.cost` gives the adapter’s cumulative `amount` and `currency`. Use the latest report, never sum snapshots. Missing telemetry means unknown. A later usage update without valid cost keeps the previous cost.
- `timing` separates waiting for capacity (`slotWaitMs`), queued messages (`queueWaitMs`) and permissions (`permissionWaitMs`). Check `firstOutputAt` for the first output and `progress` for the agent’s reported phase.

To inspect the actual replies, [follow the turn stream](follow-ups.md#follow-live-turns). You can also [compact or stop a session](follow-ups.md#compact-or-stop-a-session).

### Wait and collect results

For a dispatch with `--repo-local`, collect the pinned commit after waiting with `taube sessions fetch ID --host NAME --into DIR --json`. Review the returned localRef before merging.

To process jobs as they finish, add `--any`.

```sh
taube sessions wait --any --request-id implementation --request-id tests
```

Run one blocking `sessions wait` command per harness background job when the wait could outlast the harness's foreground limit. Leave shell `&` out of the job so the harness tracks the waiter through completion.

The first qualifying snapshot returns all selected terminal jobs in `sessions`. A running or queued request appears in `pendingSessionIds`, while `pendingRequestIds` holds only scoped names awaiting registration. Successful `--any` JSON also returns `pendingRequests`, with one `{ sessionId, requestId, label }` row per `pendingSessionIds` entry in the same order, including an empty array when none remain. An older remote receiver may omit this field.

For selector waits, `requestId` is the first explicit `--request-id` that resolves to the session, even after following a continuation or deduplicating a UUID or alias. It is `null` when no explicit request selector matches. The label comes from the selected session or its source, or is `null`. Group waits use the claim's label and `<group>.<label>` request ID, including for members awaiting registration. For the next wait, pass only pending selectors so already finished jobs are skipped.

In a dispatcher scope, the wait can start before a named job registers. Use `--timeout-ms` to bound the time spent waiting for registration and completion. A wait by session UUID requires an existing session. To wait for the latest run linked to an alias, pass `--alias NAME` instead of or next to `--request-id`, and repeat it for several aliases. The same caller and project rules apply as for dispatch, and an explicit `--dispatcher ID` must match the alias's dispatcher. The wait resolves an alias when it starts, so the alias must already exist. The wait also returns jobs that finished before it started. Read each record’s `status` and `exitCode` for the outcome. Add `--include-response` to receive the last turn’s answer as `response` on each record. Interrupted turns may contain partial text. An empty recorded reply is `""`. A session without a recorded turn returns `null`. Use `sessions turns` for the complete conversation. A detached `dispatch` prints one JSON receipt with `status: "registered"`, `sessionId`, `requestId`, `target`, and `dispatcher` after the session is registered. For a detached follow-up, it also includes `resumedFromSessionId`, the source run's ID. Inspect its outcome with `sessions wait` and its replies with `sessions turns`. A foreground dispatch writes the answer to its stdout. To send a follow-up to the running implementation job, use `taube sessions send --request-id implementation --prompt 'Include the migration check.'`.

### Recover a lost receipt

If you lose a detached receipt for an explicit request ID, repeat the dispatch on the same receiver with the same dispatcher and caller identity. The receiver returns the original receipt and session ID, even after the run finishes or the CLI restarts. Concurrent identical requests share one run. For SSH, reuse the named host. For a detached follow-up, reuse the original `--session` argument.

```bash
taube dispatch codex --detach --request-id review --prompt 'Review the migration.'
taube dispatch codex --detach --request-id review --prompt 'Review the migration.'
taube sessions wait --request-id review --exact --include-result
```

Changing the effective prompt, target, model, execution context, permission settings, or follow-up source under the same ID produces a JSON failure with `failure.code: "request_id_conflict"` and exits 1. Use a fresh request ID for a different job.

```bash
taube dispatch codex --detach --request-id review --prompt 'Write a migration.'
```

The guarantee lasts while the receiver retains the original session record. Applying `sessions prune` to that record frees the ID. Records created before receipt replay lack the metadata needed to match a retry and still reserve the ID. If initial setup failed before a receipt was saved, use `sessions wait --request-id` to inspect the recorded failure. Replaying a receipt never restarts a failed or interrupted run.

Named single-target detached dispatches and named detached follow-ups that start a new runner use receipt replay. This includes URL-backed jobs and jobs placed automatically. Foreground dispatches, unnamed detached dispatches, aliases, group member names, and follow-ups queued on a running session use their existing behavior. A queued follow-up cannot claim an explicit request ID.

An authorized retry can resume an unstarted registration when Taube proves the previous worker is dead and still holds a verifiable registration. Once start authorization is durable, a lost connection cannot authorize a second adapter. If Taube cannot verify the original attempt, it returns `request_start_uncertain`. Use the session record to inspect what happened before choosing a new request ID.

### Read the final answer

On each update, wait follows the selected ID, request ID or alias to the newest run in its conversation, including retries. If that run is outside the selected scope, use a wider scope or pass `--exact` to stay on the initially resolved run. Wait includes queued messages before reporting completion. Each record gives the returned run’s `id` and the run-local `turnNumber` of its latest recorded turn, or `null` before the first turn. When wait follows a continuation, `followedFrom` gives the original session ID.

Use `--include-result` with either wait mode for a single `result` object containing `text`, `source` and `turnNumber`. A `final` source identifies the final assistant message. A `transcript` source contains the latest completed turn’s streamed response and can include progress messages. Failed or interrupted sessions, missing journals, and unfinished turns return `result: null`.

When a foreground or detached runner records a failure or interruption, the saved session record includes an `error` string. Taube strips terminal escape sequences and normalizes whitespace and control characters, then limits the message to 1,024 UTF-16 code units. A longer message keeps its start and its end, joined by ` … ` in place of the omitted middle. The field is available in `sessions list`, `sessions watch`, and `sessions wait` with or without `--include-result`. Older records can omit the field or have a null value.

To keep long answers, use `taube dispatch <target> --result-file answer.md`. A relative path starts in the directory where you invoke Taube, even with `--cwd`. Taube writes the latest turn’s final response, falling back to its recorded assistant text, including partial answers from failed or interrupted runs. It writes UTF-8 bytes with no added newline and atomically replaces an existing file without prompting (mode 0600). An empty reply creates an empty file. With no recorded turn, the destination stays untouched.

A detached receipt gives the planned absolute `resultFile` with `resultFileSource: null`. The terminal record and wait entry give the actual path and source (`final` or `transcript`). A write failure leaves the run status intact and sets `resultFile` to null with the reason in `resultFileError`. A wait that only reads this outcome can succeed even if the worker’s write failed.

After a `sessions send` receipt, use `taube sessions wait ID --result-file answer.md`. For several sessions use `taube sessions wait ID1 ID2 --result-dir answers`. Taube creates the directory and writes one Markdown file per returned session, including with `--any`. It uses the request ID for safe, distinct names and the session UUID otherwise.

Use `--include-final-response` with either wait mode to receive `finalResponse` separately. It contains the final assistant text of the latest successfully completed turn when the adapter supplies a final-answer marker or identifiable assistant messages. Older journals, incomplete turns and adapters without usable message boundaries return `null`. In `response`, two newline characters separate identified assistant messages. Streamed chunks of one message and text without message identifiers or phase markers keep their original spacing. New transcripts omit child-agent text and history replayed while resuming a session. Combine it with `--include-response` when you need both the full streamed reply and the final message. `sessions turns` retains the full conversation.

## Prune sessions and workflows

Preview removal in the launching dispatcher’s scope. Add `--apply` only after checking the selection. Pruning removes eligible terminal records and their history, including attachments.

```sh
taube sessions prune --mine --older-than 30d
taube sessions prune --mine --max-bytes 1073741824
```

The first preview uses finish time for sessions and the terminal journal event for workflows. The second targets **workflows only**, oldest eligible first, to bring storage down to 1 GiB. You can combine both limits. Active dependents, uncertain ownership, dirty files or an advanced branch can prevent cleanup. Check `keptWorktrees` for reasons.

To remove one checkout while keeping its session record, preview `taube sessions prune --remove-worktree "$ID"`. **Adding `--apply` discards tracked and untracked changes.** The run branch stays by default. To delete it too, preview again with `--discard-commits` and inspect the commits before applying. This can also discard unsaved detached commits. Check `keptBranches` for retained branches, including those checked out elsewhere. See [worktree removal safeguards](cli.md#remove-a-dispatch-worktree).

For a discarded group member, replace ID with its session ID. Preview with `taube sessions prune --remove-worktree ID --discard-commits`. Only after confirming that the checkout and its commits can be discarded, run `taube sessions prune --remove-worktree ID --discard-commits --apply`.

[CLI reference](cli.md) · [Follow-ups and interrupts](follow-ups.md)
