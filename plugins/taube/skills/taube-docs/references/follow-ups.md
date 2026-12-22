# Follow-ups and interrupts

A follow-up sends another prompt to a conversation that already exists. Which command applies depends on the state of the run.

| State of the run | Use |
| --- | --- |
| Any, selected by Taube ID or alias | [`dispatch --session` or `dispatch --alias`](#send-a-prompt-to-an-existing-conversation) |
| `running` | [`sessions send`](#send-a-follow-up) |
| `running`, change course now | [`sessions send --interrupt`](#interrupt-the-running-turn) |
| `completed` | [`sessions resume`](resume.md) |
| `failed` or `interrupted` | [`sessions continue`](resume.md#continue-a-failed-or-interrupted-run) |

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
`--effort`, and `--session-mode` only when starting a new conversation.
Use `--accept-edits` or `--no-accept-edits` to switch the session mode on a terminal follow-up, including `sessions resume` and `sessions continue`. Omit both to inherit the recorded request. Use `--no-allow` to clear inherited allowances. A running session rejects all three flags before enqueue.
`--permission-mode` overrides the inherited permission mode when a follow-up starts a new run.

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

Before retrying a prompt, inspect `promptDelivered` on that attempt, or on the queued message in `sessions turns`. A value of `false` confirms it did not reach the adapter. A value of `true` confirms delivery, and `null` leaves delivery uncertain. Retrying in the last two cases can repeat work.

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

## Follow live turns

```sh
taube sessions turns "$session_id" --watch
taube sessions turns "$session_id" --watch --deltas
```

Choose the first command for complete snapshots or the second for incremental JSON lines. Start with the `snapshot` at `seq: 0`. Replace all state on any later snapshot. Expect consecutive sequence numbers on this connection. On a gap or disconnect, restart the command and rebuild from the new snapshot.

Track turns by number and messages by `messageId`. Append `responseAppend` for text and replace indexed events on updates. A `turn_end` can precede more turns. Follow session status through termination. For client types and field handling, see the [delta events](cli.md#inspect-a-conversation) and [stream contract](cli.md#stream-contract).

For a TypeScript client, use the package’s [stream contract](cli.md#stream-contract). Parse each JSON line and check its shape. The types describe the output and supply no runtime parser.

```ts
import { contractVersion, type SessionEvent, type TurnsSnapshot, type TurnDelta } from "@losoft/taube/contract";
```

Use `TurnsSnapshot` for the first command and `TurnDelta` for the second. The package’s `contractVersion` tracks breaking changes. The separate `taube sessions watch` command emits `SessionEvent` lines. On reconnect, use each session’s `eventWatermark` in the snapshot as its replay boundary. Deduplicate sequenced caller events by receiving host, session ID and `seq`. Use one stable local identity when the host is absent. Legacy events without a sequence have no durable key. Skip unknown event variants. Keep these sequences separate from the connection-local delta counter.

## Compact or stop a session

When [context usage](parallel-jobs.md#inspect-a-running-job) is high, use `taube sessions compact "$session_id"` if the running adapter advertises `compact`. It queues behind the active turn. Verify the recorded turn and next `contextWindow` report. Local turn history stays available.

To end a job, use the original dispatcher and check the exact run after requesting the stop.

```sh
taube sessions stop "$session_id"
taube sessions wait "$session_id" --exact
```

A queued job can stop before adapter startup. For a running job, `stopping` confirms acceptance. Check for `interrupted` and exit code 130 on the record. Inspect partial edits before [continuing](resume.md#continue-a-failed-or-interrupted-run). To keep the runner and redirect its work, [interrupt the turn](#interrupt-the-running-turn).

[CLI reference](cli.md) · [Resume a native session](resume.md)
