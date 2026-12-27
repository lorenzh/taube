# Follow-ups and interrupts

A follow-up sends another prompt to a conversation that already exists, so the agent keeps its context. Which command you need depends on the state of the run.

| State of the run | Use |
| --- | --- |
| `queued` | Wait until it runs, or [stop it](#compact-or-stop-a-session). Taube rejects follow-ups to a queued run. |
| Any other, selected by Taube ID or alias | [`dispatch --session` or `dispatch --alias`](#send-a-prompt-to-an-existing-conversation) |
| `running` | [`sessions send`](#send-a-follow-up) |
| `running`, change course now | [`sessions send --interrupt`](#interrupt-the-running-turn) |
| `completed` | [`sessions resume`](resume.md) |
| `failed` or `interrupted` | [`sessions continue`](resume.md#continue-a-failed-or-interrupted-run) |

## Send a prompt to an existing conversation

Use a Taube ID from a dispatch receipt or the sessions list, or give the conversation a name with `--alias`. If the run is still working, your prompt is queued behind the current turn. If it has finished, Taube loads the conversation and starts a new run.

```sh
taube dispatch codex --alias review --prompt "Check the change."
taube dispatch --alias review --prompt "Check the test results."
taube dispatch --session "$session_id" --prompt "Summarize what changed."
```

The first command starts a new alias, so it needs a target. The second one continues that conversation. Use either `--alias` or `--session`, not both.

An alias belongs to the calling harness, its conversation ID and the project root. Outside Git, Taube uses the directory you run it in.

### What a follow-up keeps

A follow-up uses the latest linked run of the conversation and keeps its target and working directory. `--cwd`, `--model`, `--effort` and `--session-mode` work only for a new conversation.

You can change these settings when a follow-up starts a new run, also with `sessions resume` and `sessions continue`:

| Option | Effect |
| --- | --- |
| `--accept-edits` or `--no-accept-edits` | Switch the session mode. Without either, the recorded request stays. |
| `--allow` | Replace the inherited [allowances](permissions.md#allow-a-tool-or-command-up-front). |
| `--no-allow` | Clear the inherited allowances. |
| `--permission-mode` | Replace the inherited permission mode. |

A follow-up to a running session can't change them. Taube rejects `--accept-edits`, `--no-accept-edits` and `--no-allow` before it queues the message, and also an `--allow` list or a `--permission-mode` that differs from the session's own.

### Run a follow-up in the background

For a finished run, use `taube dispatch --session ID --detach --request-id NAME`. A background worker loads the conversation. The receipt has the new `sessionId` and the ID of the source run as `resumedFromSessionId`. Collect the result with `taube sessions wait --request-id NAME --include-result`. A foreground follow-up can have a request ID too.

With an alias, use `dispatch --alias NAME --detach` and collect several with `sessions wait --alias A --alias B --include-result`. The alias already names the conversation, so you can't combine it with `--request-id` on dispatch.

If the run is still working, you get a receipt for a queued message with `status: "queued"`, even with `--detach`. A queued message has no run of its own. Leave out `--request-id`, collect the run with `taube sessions wait ID` and check the delivery with `sessions turns`. If the receipt gets lost and Taube can't tell whether the message arrived, it reports the error and stops the attempt.

### Select a run by alias

`--alias NAME` also works with `sessions turns`, `wait`, `stop`, `send` and `watch`. It selects the latest linked run. The caller and project rules are the same as for dispatch, and an explicit `--dispatcher ID` must match the alias's dispatcher.

`sessions wait` accepts several `--alias` flags. The aliases must exist when the wait starts. If you pass an alias as a request ID by mistake, Taube exits with a hint to use `--alias`.

### Before you retry a prompt

Check `promptDelivered` on that attempt, or on the queued message in `sessions turns`:

- `false` means that the prompt didn't reach the adapter. You can send it again.
- `true` means that it did. Sending it again can repeat work.
- `null` means that Taube doesn't know. Sending it again can repeat work too.

## Send a follow-up

`sessions send` queues a message for a running session. The agent gets it in the **same ACP session** when the current turn finishes. Take the Taube `id` from `taube sessions --status running`. The default scope is the current dispatcher. Use `--dispatcher ID` or `--all` for another one.

```sh
taube sessions send "$session_id" --prompt 'Also check the migration tests.'
taube sessions send "$session_id" --prompt-file ./review-notes.txt
```

Without an input flag, `sessions send` reads stdin. Follow-ups run in the order Taube accepts them.

If the run has already finished, `sessions send` prints the next step: `sessions resume` for a completed run, `sessions continue` for a failed or interrupted one. If the record has no dispatcher or no native ACP session ID, it suggests a fresh dispatch to the same target. If you sent by alias and only just started a follow-up, try again in a moment.

### Check the delivery

You get a JSON receipt with `sessionId`, `messageId` and `status: "queued"` once the runner has accepted the message. To follow that `messageId`, watch `messages` with `sessions turns --request-id NAME --watch` or `sessions turns --alias NAME --watch`.

| Status | Meaning |
| --- | --- |
| `queued` | The message hasn't been sent yet. |
| `delivered` | It was sent to the adapter. `turnNumber` names the turn, which has the same `messageId`. |
| `discarded` | It won't be sent, for example because the runner ended first. |
| `unknown` | The worker died while sending and couldn't record the outcome. |

`delivered` doesn't mean that the agent has finished. Check the status of the turn for that. A running session from an older Taube version can accept a follow-up but leave out `messageId`.

A foreground `dispatch` streams the replies in order, separated by a newline. In JSON mode, `text` has the combined replies.

### Queue limits

The queue takes up to 16 waiting messages of up to 1 MiB of UTF-8 text each. It lives in the dispatch process and ends with it: a failed turn, or a stop request, ends the dispatch and discards the waiting messages. A turn cancelled by `--interrupt` doesn't end the dispatch. A finished dispatch takes no more messages. Check the final outcome with `sessions watch --once --id` and the Taube ID.

Local senders connect to the dispatch over loopback, with a temporary private endpoint file in the Taube home. The file never contains message text. If your environment blocks local connections, you can still run one-shot dispatches.

### Interrupt the running turn

To redirect an agent now, add `--interrupt`. Taube cancels the running turn with ACP `session/cancel`. Once the adapter acknowledges that, it gets your message in the same ACP session and run, so the agent keeps its context.

```sh
taube sessions send "$session_id" --interrupt --prompt 'Stop the refactor. Fix the failing test first.'
taube sessions send --request-id implementation --interrupt --discard-queued --prompt-file ./new-plan.txt
```

A cancelled turn can leave partial edits in the working tree. Taube doesn't roll them back. It adds a note to your message that asks the agent to check the current state first. Set `defaults.interruptNote` to `false` to send the message unchanged.

| Option | Effect |
| --- | --- |
| `--discard-queued` | Discard the messages that were queued when the interrupt arrived. They report `status: "discarded"` with `reason: "interrupt"`. Messages sent later stay queued. Without it, queued messages keep their order behind the new message. |
| `--force` | Interrupt a session that another dispatcher owns, or a session without an owner. Without it, only the owning dispatcher can interrupt. A forced interrupt needs an actor that Taube identifies from the environment: `TAUBE_DISPATCHER`, or a caller conversation that Taube detects. |
| `--interrupt-timeout-ms MS` | Allow `MS` (default 10000) for both cancellation and confirmation of the replacement. Forced-stop cleanup can take longer. |

Taube identifies the interrupting dispatcher from the environment, not from `--dispatcher`. It uses `TAUBE_DISPATCHER`, otherwise the caller's default dispatcher. Caller options such as `--caller-harness` only select the session. To interrupt a session that was started with `--dispatcher ID` without `--force`, set `TAUBE_DISPATCHER=ID`. The actor is recorded in `interruptedBy` and in the session record's `interrupted` list.

#### Results

With `--interrupt`, every result is one JSON line on stdout:

| Result | Exit | Meaning |
| --- | --- | --- |
| `{"sessionId","messageId","status":"delivered","turn":4,"interrupted":{"turn":3,"at":"…"},"discarded":["…"]}` | 0 | Turn 3 was cancelled and turn 4 started with the message. |
| `{"sessionId","messageId","status":"queued","interrupted":null}` | 0 | No turn was running, or the turn finished before the cancel took effect. The message is an ordinary follow-up without the interrupt note. |
| `{"sessionId","messageId","status":"forced_stop","interrupted":{"turn":3,"at":"…"},"next":"taube sessions continue ID"}` | 2 | The turn ignored the cancel for the whole grace period. The runner stopped its adapter. The run ended `interrupted` with `failure.code: "interrupt_timeout"`. The message and the remaining queue are discarded with `reason: "forced_stop"`. Taube prints this receipt only after the journal and the session record are saved. Otherwise the result is `outcome_unknown`. |
| `{"sessionId","status":"error","code":"…","message":"…"}` | 1 | The interrupt failed. The same message goes to stderr. `sessionId` is `null` if it failed before Taube found the session. |

Error codes are `usage`, `not_found`, `not_running`, `not_owner`, `interrupt_pending`, `unsupported` and `outcome_unknown`.

- `interrupt_pending`: another interrupt is still pending. The second one fails at once, and Taube sends only one cancel.
- `not_running`: there is no running turn to redirect. If the run ends for another reason before the redirect, Taube keeps that outcome and records the message as discarded.
- `unsupported`: the runner is from an older Taube version. Nothing was sent to it.
- `outcome_unknown`: Taube couldn't confirm or save the result. See [How the handoff works](#how-the-handoff-works).

#### Pending permission requests

The interrupt answers each pending permission request of the turn as `cancelled` with `decidedBy: "interrupt"`. If you answer such a request later with `sessions permission ID REQUEST_ID --option …`, you get `{"error":"stale"}` and exit code 1, also after the run has finished.

#### Wait for an interrupted run

A foreground `dispatch` stays attached. It writes `taube: turn 3 interrupted by DISPATCHER` to stderr and exits with the final code of the run. Its JSON result, `sessions watch` and `sessions wait --include-result` have `interrupted: [{turn, messageId, dispatcher, at, outcome}]` in turn order.

A wait follows the run to its final result. To wait for one turn, also when an interrupt ended it, use `sessions wait ID --exact-turn N`:

```sh
taube sessions wait "$session_id" --exact-turn 3 --include-result
```

The entry has `exactTurn: {number, status, stopReason, finishedAt, interruptedBy?}` and `turnNumber: N`. With `--include-result`, `result` is the turn's answer if it completed, or `null` if it was interrupted or failed. The wait exits 1 on timeout or when the run ended without turn N.

#### How the handoff works

You need this only if you read the journal or got `outcome_unknown`.

- **Acknowledged.** Once the adapter acknowledges the cancel, `sessions wait --exact-turn` can return. The final `interruptedBy` link may still be missing at that point.
- **Confirmed.** A turn update or permission request from the replacement confirms it. A response to it also counts, including an error response. Session-wide updates such as usage don't. Taube then writes the end of the cancelled turn with `interruptedBy`, the discarded backlog and the replacement turn, in this order.
- **Not confirmed in time.** One grace period covers the cancel and the handoff. If the handoff isn't confirmed and saved by then, the sender gets `outcome_unknown`. You can still interrupt the outstanding prompt. If the confirmation comes later, Taube still records the redirect and applies `--discard-queued` to the original backlog.
- **Adapter lost.** Taube writes the end of the cancelled turn without `interruptedBy`.

## Follow live turns

```sh
taube sessions turns "$session_id" --watch
taube sessions turns "$session_id" --watch --deltas
```

The first command prints complete snapshots. The second prints incremental updates. Both write JSON lines. For the second one:

- The first line is a `snapshot` with `seq: 0`. If another snapshot arrives later, replace all your state with it.
- Sequence numbers are consecutive on one connection. If there is a gap or the connection drops, restart the command and rebuild from the new snapshot.
- Track turns by number and messages by `messageId`. Append `responseAppend` to the text and replace indexed events when they are updated.
- More turns can follow a `turn_end`. Follow the session status until the run ends.

For the fields, see the [delta events](cli.md#inspect-a-conversation).

For a TypeScript client, import the types of the [stream contract](cli.md#stream-contract). They describe the output but don't parse it. Parse each JSON line yourself and check its shape.

```ts
import { contractVersion, type SessionEvent, type TurnsSnapshot, type TurnDelta } from "@losoft/taube/contract";
```

Use `TurnsSnapshot` for the first command and `TurnDelta` for the second. `contractVersion` tracks breaking changes. Skip event variants you don't know.

`taube sessions watch` is a separate command and emits `SessionEvent` lines. When you reconnect, use the `eventWatermark` of each session in the snapshot as its replay boundary. Deduplicate caller events that have a sequence by receiving host, session ID and `seq`. If there is no host, use one stable local identity. Legacy events without a sequence have no durable key. Don't mix these sequences with the counter of the delta stream.

## Compact or stop a session

When [context usage](parallel-jobs.md#inspect-a-running-job) is high, run `taube sessions compact "$session_id"`. The running adapter must advertise `compact`. The request queues behind the active turn. Check the recorded turn and the next `contextWindow` report to see if it worked. The local turn history stays available.

To end a job, request the stop with the original dispatcher, then wait for that exact run:

```sh
taube sessions stop "$session_id"
taube sessions wait "$session_id" --exact
```

For a running job, `stopping` only means that the runner accepted the request. The job has ended when the record shows `interrupted` and exit code 130. A queued job can stop before its adapter starts.

Look at partial edits before you [continue](resume.md#continue-a-failed-or-interrupted-run). If you'd rather keep the run and change its work, [interrupt the turn](#interrupt-the-running-turn).

[CLI reference](cli.md) · [Resume a native session](resume.md)
