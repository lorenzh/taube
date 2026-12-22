# Resume a native session

Use the Taube ID of a completed run or its dispatcher-scoped request ID.

```sh
taube sessions resume "$session_id" --prompt "Run the second check."
taube sessions resume --dispatcher review --request-id first-check --prompt-file next.txt --output json
```

With no prompt flag, Taube reads the instruction from stdin.

To change the instruction of a run that is still working, use [`sessions send --interrupt`](follow-ups.md#interrupt-the-running-turn) instead. It keeps the run and its context.

## Continue a failed or interrupted run

Use `sessions continue` when the source has status `failed` or `interrupted` and a recorded ACP session ID. Choose one Taube ID or one request ID.

```sh
taube sessions continue "$session_id"
taube sessions continue --request-id first-check --dispatcher review --output json
taube sessions continue "$session_id" --prompt-file recovery.txt
```

On Linux, Taube recognizes a previous boot using the host identifier recorded when a run starts. For older records it checks the local system journal. If the origin cannot be verified, the run keeps its recorded status.

A [forced stop after an interrupt](follow-ups.md#interrupt-the-running-turn) ends the run `interrupted` and prints this command as `next`.

At a terminal, the command immediately asks the agent to check partial work and finish the original task. Empty or whitespace-only stdin selects the same default. To supply your own instruction, use `--prompt TEXT`, `--prompt-file FILE`, or pipe text to the command. An explicit prompt or file must contain nonblank text.

## How both commands load the session

Both commands use the current dispatcher by default. Use `--mine` for that scope or `--dispatcher ID` to select one explicitly. The original working directory must still exist. Restore it first if a reboot removed it.

[**Experimental**](remote-hosts.md#remote-hosts). For a run on a remote host, add the `--host NAME` from its receipt. The remote host owns the record and loads the session.

The new record captures the caller and process directory of the follow-up. Read its `caller` and `dispatcherCwd` fields with `taube sessions list`.

Try without caller flags first. If Taube returns `caller_required` or `caller_ambiguous`, retry with `--caller-harness NAME --caller-session-id ID`. If the source uses the dispatcher derived from the manual pair, reuse the pair to select that scope. If the source uses a different dispatcher, select it with `--dispatcher ID`. See [caller and dispatcher rules](cli.md#identify-the-calling-conversation).

Taube starts a fresh adapter for the original target in the original working directory. Taube preserves the source record and journal. The adapter must retain the native session. Taube prefers `session/load` when the adapter advertises `loadSession`. Otherwise it uses `session/resume` if advertised. The JSON result contains the new Taube `sessionId`, the source’s Taube ID in `resumedFromSessionId`, and their shared `acpSessionId`. Its journal starts with the new prompt. Use the new Taube ID for the next follow-up.

ACP loads the adapter’s latest state. An earlier Taube ID cannot restore a historical checkpoint. Taube checks its local records and rejects a superseded source. A failed load leaves the source eligible for another attempt. If a run fails after loading the session, use `sessions continue` with that failed run’s Taube ID. A load error ends the attempt without starting a fresh conversation.

Taube restores the source run’s last confirmed model and effort before it sends the new prompt. It restores the model first because changing it can change which effort values are available. If the adapter cannot restore and confirm a saved value, Taube reports the error and ends the run before sending the prompt.

If Codex emits a recognized model mismatch notice during loading or at the start of the reply, Taube sends it to stderr and records it in `warnings` separately from the answer. Check `selection.confirmed` for the restored selection before interpreting the notice.

When Taube records a failed or interrupted restoration, `sessions continue` retries the original goal in `selection.requested`. The record’s `selection.confirmed` shows the values the adapter last reported. After a turn starts, `sessions continue` uses that run’s last confirmed values.

When load omits selection metadata, Taube can reuse a configuration option ID previously advertised for the same native session. The setter must confirm the selection in its response or a session update. Older records may lack option IDs. If Taube has neither a usable setter nor confirmation of a saved value, the run ends before the prompt.

Settings without a prior confirmation use the adapter’s loaded values. The same rules apply to `dispatch --session` and `dispatch --alias` when they load a finished run. See [model and effort selection](cli.md#choose-a-model-and-effort) for the JSON fields.

Taube inherits its ACP permission policy from the source run and defaults to `deny` for older records without a saved mode. Use `--permission-mode deny` or `--permission-mode caller` to override it for the new run.

Each Taube home permits one resume or continue operation at a time for a target and native session ID. The operating system releases the lock when the runner exits, including after a crash. This lock requires a filesystem that supports SQLite locking.
