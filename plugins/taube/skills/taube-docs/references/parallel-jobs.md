# Parallel jobs and groups

Start several dispatches in the background, wait for them and collect their answers. A group sends one brief to several targets.

## Coordinate parallel dispatches

Give each job a request ID, so you can wait for it by name. Run the dispatches and the wait with the same dispatcher, from a caller Taube can detect.

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt-file implementation.md
taube dispatch codex --detach --request-id tests --prompt-file tests.md
taube sessions wait --request-id implementation --request-id tests --include-response --timeout-ms 300000
```

`--detach` runs a dispatch in the background and prints a JSON receipt. `sessions wait` blocks until both jobs end.

Tell the dispatched agent to finish its work and collect its background results before it ends its turn. Taube doesn't wake it up when an internal job finishes. On Linux, Taube also terminates background processes that keep the run marker when the dispatch finishes or stops.

A request ID stays reserved while its session record exists, also after the job has finished. Named dispatches need a local session store that supports hard links.

You can mix agents in one batch. Here Codex summarizes the changes and Claude Code reviews them.

```sh
export TAUBE_DISPATCHER="review-$(node -p 'crypto.randomUUID()')"
taube dispatch codex --detach --request-id implementation --prompt 'Summarize the changes.'
taube dispatch claude --detach --request-id review --prompt 'Review the changes for regressions.'
taube sessions wait --request-id implementation --request-id review --include-result
```

### Isolate a job in a local worktree

With `--worktree`, a job works in its own checkout, so its edits stay apart from yours and from those of other jobs. Run the command from a Git checkout and pick a new name.

```sh
taube dispatch codex --detach --worktree migration --worktree-base main --prompt 'Draft the migration.'
taube sessions wait "$ID" --exact --include-result
```

Use the `sessionId` from the receipt for `ID`. Leave out `--worktree-base` to start at the current HEAD.

Taube creates `.worktrees/migration` on branch `taube/migration`. If you started in a subdirectory, or set one with `--cwd`, the agent starts in the same subdirectory of the worktree. `worktree.base` holds the commit it started from.

Uncommitted changes stay in your checkout and aren't copied. `dirtyAtStart` tells you when the agent may be missing some. It is true only when your checkout was dirty **and** the base resolved to its HEAD, even if you named it by another ref. With a different base commit it is false, even for a dirty checkout.

If the worktree can't be created, see [repository and base errors](troubleshooting.md#dispatch-cannot-create-a-worktree).

The receipt starts with `changes: null`. After each turn and at the end, `worktree.changes` has the file, line and commit counts. If you see `changesError`, the counts can be from an earlier sample. Follow-ups use the same checkout and start a new sample sequence.

#### Prepare a fresh worktree

A setup profile runs a command in the new worktree before the agent starts, for example to install dependencies. It runs with your account's rights, even under `deny`. Review the command and get consent before you run it. Use a trusted executable that lives outside the checkout.

```sh
taube config set setupProfiles.prepare '{"argv":["/opt/bin/prepare-project"],"timeoutMs":300000,"env":{"CI":"1"}}'
taube dispatch codex --worktree --setup prepare --prompt 'Check the prepared project.'
```

Setup runs once, after the job gets its slot and before the adapter starts. It sees a filtered PATH and the environment from the profile. If it fails, check `setup` in the session record and `setup-logs/SESSION_ID.log` in the Taube home. Follow-ups keep the setup record and don't run it again.

### Send the same brief to a group

A group gives several agents the same prompt, for example to compare their answers.

```sh
taube dispatch --detach --group compare --prompt-file brief.md --worktree \
  --target 'codex,model=MODEL,effort=high,label=first' \
  --target 'claude,model=MODEL,effort=high,label=second' --result-dir answers
taube sessions wait --group compare --include-result
```

Replace each `MODEL` and effort with values the target supports. A group needs `--detach` and at least two `--target TARGET[,model=ID][,effort=LEVEL][,label=NAME]` options. Quote each one. Commas separate the fields, and values may contain equals signs. The prompt can also come from stdin.

These options are for single dispatches and can't be used with a group: a positional target, `--model`, `--effort`, `--session`, `--alias`, `--request-id` and `--result-file`.

#### Names and labels

- A group name is unique per dispatcher. Without `--group`, Taube generates `g-<8 hex>`.
- Names and labels start with an ASCII letter or digit and have up to 64 letters, digits, underscores and hyphens.
- A label defaults to `<one-based index>-<target>`. Labels must be unique, ignoring case. Choose another one for `lock` or when the default is too long.
- Each member gets the request ID `<group>.<label>`.

The receipt has the group name and one indexed participant per worker. All workers register before any adapter starts, then each takes its own queue slots as they become free. If one registration fails, the whole launch stops and the group name stays reserved.

#### Permissions and worktrees

Members that may write need a decision from you. Pass `--worktree` to give each member its own branch and directory from the same base, or `--shared-cwd` to let them write to the same directory. Use `--worktree` without a name.

Taube asks for this with `--accept-edits`, `--permission-mode caller`, any requested `--session-mode` or an allowance other than read, search, think or fetch. Configured defaults count too.

To answer permission requests, list them with `sessions permissions --group NAME --wait`. Then answer each with `sessions permission`, using the session ID from the list.

#### Wait for a group

`sessions wait --group NAME` returns the members in index order and counts the completed, failed and interrupted ones. Use the dispatcher that started the group, here and for the other `--group` commands.

- **Exit 0** means that you got the results. Members can still have failed. A timeout exits 1, prints the pending labels on stderr and leaves stdout empty.
- `--any` returns partial results as soon as one member finishes.
- `--exact` stays on the original runs. Without it, the wait follows continuations.
- `--result-dir DIR` saves one answer per member that recorded a turn.

A member that never registered has a `registrationError` and no turn. Compare concrete model IDs only when `reportedModelSource` is `adapter`.

`sessions list --group NAME` and `sessions stop --group NAME` select the original runs.

Use `--group` once per command. For several groups, run one `sessions wait --group NAME` each. To wait for some members of different groups in one call, repeat `--request-id` with their member IDs.

```sh
taube sessions wait --request-id compare.first --request-id review.second --include-result
```

Review each member's branch before you merge it or [remove its worktree](#remove-one-worktree). Receipts show `changes: null`, and wait entries report the sampled changes.

### Inspect a running job

```sh
taube sessions list --status queued
taube sessions list --status running --output text
taube sessions watch --id "$ID"
taube sessions watch --id "$ID" --status finished --once
```

The third command starts with a snapshot and follows the run until it ends. The last one prints nothing until the run finishes, or returns at once if it already has. `finished` covers completed, failed and interrupted jobs, so check `status` and `exitCode` on the record.

Use JSON, the default, for automation. If the list is empty, check the [scope counts](concepts.md#read-sessions-by-caller).

These fields show what a job is doing:

- `lastActivityAt` is the last time (UTC) the run had agent text, tool activity or a permission event. Updates that change only this field can be grouped over five seconds and never wake `--once`. A resumed run starts without it.
- `contextWindow.used` and `size` count tokens. `contextWindow.cost`, if present, is the adapter's running total as `amount` and `currency`. Read the latest report and never add up snapshots. No value means unknown. If an update has no valid cost, the previous cost stays.
- `timing` splits the waiting time into capacity (`slotWaitMs`), queued messages (`queueWaitMs`) and permissions (`permissionWaitMs`). `firstOutputAt` is the time of the first output.
- `progress` is the phase the agent reported.

To read the replies while they arrive, [follow the turn stream](follow-ups.md#follow-live-turns). You can also [compact or stop a session](follow-ups.md#compact-or-stop-a-session).

### Wait and collect results

By default, `sessions wait` returns when all selected jobs have ended, including jobs that ended before you started waiting. Read the `status` and the exit code on each record for the outcome.

| To get | Add |
| --- | --- |
| One answer per job as a `result` object | `--include-result` |
| The full reply of the last turn as `response` | `--include-response` |
| Only the last message as `finalResponse` | `--include-final-response` |
| The answer in a file | `--result-file PATH` for one session, `--result-dir DIR` for several |
| A limit on the wait | `--timeout-ms MS` |

See [Read the final answer](#read-the-final-answer) for how they differ.

#### Collect jobs as they finish

Add `--any` to return as soon as one job has ended.

```sh
taube sessions wait --any --request-id implementation --request-id tests
```

`sessions` holds all selected jobs that have ended by then. The rest is still pending:

- `pendingSessionIds` lists running and queued sessions.
- `pendingRequestIds` lists only names that haven't registered yet.
- `pendingRequests` has one `{ sessionId, requestId, label }` row per `pendingSessionIds` entry, in the same order. It is an empty array when none remain. An older remote receiver may omit it.

Pass only the pending selectors to the next wait, so you don't get finished jobs again.

In `pendingRequests`, `requestId` is the first `--request-id` you passed that resolves to the session, even after Taube followed a continuation or merged it with a UUID or alias. It is `null` when no `--request-id` matches. The label comes from the selected session or its source, or is `null`. A group wait uses the label and the `<group>.<label>` request ID from registration, also for members that haven't registered yet.

If the wait could outlast the foreground limit of your harness, run it as a background job of the harness, one blocking `sessions wait` per job. Leave out the shell `&`, so the harness can track the waiter to the end.

#### Choose what to wait for

- **Request ID.** Within a dispatcher scope, you can start waiting before the job registers. `--timeout-ms` limits the time for registration and completion together.
- **Taube ID.** The session must already exist.
- **Alias.** Pass `--alias NAME` instead of or next to `--request-id`, and repeat it for several aliases. Taube looks the alias up when the wait starts, so it must already exist. The caller and project rules are the same as for dispatch, and an explicit `--dispatcher ID` must match the alias's dispatcher.

#### Read the receipt

A detached `dispatch` prints one JSON receipt after the session is registered. It has `status: "registered"`, `sessionId`, `requestId`, `target` and `dispatcher`. A detached follow-up also has `resumedFromSessionId`, the ID of the source run. The receipt doesn't tell you how the job went. Use `sessions wait` for the outcome and `sessions turns` for the full conversation.

A foreground dispatch writes the answer to its stdout.

To send a follow-up to a running job, use `taube sessions send --request-id implementation --prompt 'Include the migration check.'`.

#### Fetch the commit of a `--repo-local` job

[**Experimental**](remote-hosts.md#remote-hosts). After waiting, run `taube sessions fetch ID --host NAME --into DIR --json`. Review the returned localRef before you merge it.

### Recover a lost receipt

If you lose the receipt of a detached job, repeat the same dispatch. You get the original receipt and session ID back, even after the run has finished or the CLI was restarted. Identical requests at the same time share one run.

```bash
taube dispatch codex --detach --request-id review --prompt 'Review the migration.'
taube dispatch codex --detach --request-id review --prompt 'Review the migration.'
taube sessions wait --request-id review --exact --include-result
```

This works when the request ID, dispatcher, caller and receiver are the same as before. For SSH, use the same named host. For a detached follow-up, use the original `--session` argument.

If you change the request under the same ID, you get a JSON failure with `failure.code: "request_id_conflict"` and exit code 1. That covers the effective prompt, target, model, effort, execution context, permission settings, result file, queue timeout and follow-up source. Use a new request ID for a different job. This one fails:

```bash
taube dispatch codex --detach --request-id review --prompt 'Write a migration.'
```

#### What a repeated dispatch can't do

- It never restarts a failed or interrupted run. You get the old receipt.
- It works only while the receiver has the original session record. Removing the record with `sessions prune --apply` frees the ID.
- Records from before receipt replay lack the data to match a retry. They still reserve the ID.
- If setup failed before a receipt was saved, look up the failure with `sessions wait --request-id`.

Receipt replay covers named detached dispatches to one target and named detached follow-ups that start a new runner, including URL-backed jobs and jobs placed automatically. It doesn't cover foreground dispatches, unnamed detached dispatches, aliases, group member names or follow-ups queued on a running session. A queued follow-up can't claim a request ID at all.

If the first worker died before it started the adapter, an authorized retry can start the registered job. Taube must be able to prove that the worker is dead and that its registration is intact. Once the start is saved as authorized, a lost connection can't start a second adapter. If Taube can't verify the first attempt, it returns `request_start_uncertain`. Check the session record to see what happened before you choose a new request ID.

### Read the final answer

Use `--include-result` for the answer. It works with and without `--any` and gives you one `result` object with `text`, `source` and `turnNumber`:

- `source: "final"` means that `text` is the final assistant message.
- `source: "transcript"` means that `text` is the streamed response of the latest completed turn. It can include progress messages.

`result` is `null` for failed or interrupted sessions, missing journals and unfinished turns.

The other two options return more or less text:

- `--include-response` returns the reply of the last turn as `response`. An interrupted turn can have partial text. An empty reply is `""`, and a session without a recorded turn has `null`. Two newlines separate identified assistant messages. Chunks of one message, and text without message identifiers or phase markers, keep their original spacing.
- `--include-final-response` returns the final assistant text of the latest turn as `finalResponse`. The turn must have completed, and the adapter must mark its final answer or send identifiable messages. Otherwise it is `null`, also for older journals.

You can combine them. New transcripts leave out text from child agents and history that was replayed on resume. `sessions turns` has the full conversation.

#### Which run you get

A wait follows the selected ID, request ID or alias to the newest run of its conversation, including retries. It also waits for queued messages. If the newest run is outside the selected scope, widen the scope or pass `--exact` to stay on the run you selected.

Each record has the `id` of the returned run and the `turnNumber` of its latest recorded turn, or `null` before the first turn. Turn numbers count within one run. If the wait followed a continuation, `followedFrom` has the original session ID.

#### Read the error of a failed run

A failed or interrupted run has an `error` string in its session record. You see it in `sessions list`, `sessions watch` and `sessions wait`, with or without `--include-result`. Older records can omit it or have a null value.

Taube strips terminal escape sequences, normalizes whitespace and control characters, and limits the message to 1,024 UTF-16 code units. A longer message keeps its start and its end, joined by ` … `.

#### Save answers to files

To keep long answers, use `taube dispatch <target> --result-file answer.md`. A relative path starts in the directory where you run Taube, even with `--cwd`.

Taube writes the final response of the latest turn. If there is none, it writes the recorded assistant text, including partial answers from failed or interrupted runs. The file is UTF-8 without an added newline and has mode 0600. **An existing file is replaced without asking.** An empty reply creates an empty file. If no turn was recorded, Taube leaves the destination alone.

A detached receipt has the planned absolute path as `resultFile`, with `resultFileSource: null`. The finished record and the wait entry have the actual path and source (`final` or `transcript`). If writing fails, the run keeps its status, `resultFile` is null and `resultFileError` has the reason. A wait that only reads this outcome can still succeed.

After a `sessions send` receipt, use `taube sessions wait ID --result-file answer.md`. For several sessions use `taube sessions wait ID1 ID2 --result-dir answers`. Taube creates the directory and writes one Markdown file per returned session, also with `--any`. The file is named after the request ID if that is safe and unique, otherwise after the session UUID.

## Prune sessions and workflows

Pruning deletes finished session and workflow records with their history and attachments. Without `--apply` you only get a preview. Check the selection before you add it.

```sh
taube sessions prune --mine --older-than 30d
taube sessions prune --mine --max-bytes 1073741824
```

The first command previews sessions and workflows that finished more than 30 days ago. For workflows, the terminal journal event counts. The second one covers **workflows only** and selects the oldest eligible ones until storage is down to 1 GiB. You can combine both limits.

Active dependents, uncertain ownership, dirty files or a branch that has moved on can prevent cleanup. `keptWorktrees` has the reasons.

### Remove one worktree

To remove one checkout and keep its session record, preview `taube sessions prune --remove-worktree "$ID"`. **Adding `--apply` discards tracked and untracked changes.**

The run branch stays by default. To delete it too, preview again with `--discard-commits` and inspect the commits before you apply. This can also discard detached commits that aren't saved anywhere else. `keptBranches` lists the branches that stay, including those checked out elsewhere. See [worktree removal safeguards](cli.md#remove-a-dispatch-worktree).

For a group member whose work you don't want, use its session ID. Preview with `taube sessions prune --remove-worktree ID --discard-commits`. Once you're sure that the checkout and its commits can go, run `taube sessions prune --remove-worktree ID --discard-commits --apply`.

[CLI reference](cli.md) · [Follow-ups and interrupts](follow-ups.md)
