# Resume a native session

Send another prompt to a run that has completed. Use its Taube ID, or its request ID together with the dispatcher it belongs to.

```sh
taube sessions resume "$session_id" --prompt "Run the second check."
taube sessions resume --dispatcher review --request-id first-check --prompt-file next.txt --output json
```

Without a prompt flag, Taube reads the instruction from stdin.

If the run is still working, use [`sessions send --interrupt`](follow-ups.md#interrupt-the-running-turn) to change its instruction. That keeps the run and its context.

## Continue a failed or interrupted run

Use `sessions continue` when a run has the status `failed` or `interrupted` and a recorded ACP session ID. Select it with one Taube ID or one request ID.

```sh
taube sessions continue "$session_id"
taube sessions continue --request-id first-check --dispatcher review --output json
taube sessions continue "$session_id" --prompt-file recovery.txt
```

The first command needs no prompt. At a terminal, it asks the agent right away to check partial work and finish the original task. The same happens if stdin is empty or has only whitespace.

To give your own instruction, use `--prompt TEXT` or `--prompt-file FILE`, or pipe text to the command. An explicit prompt or file must contain nonblank text.

After a [forced stop](follow-ups.md#interrupt-the-running-turn), the run is `interrupted` and the output has this command as `next`.

After a reboot on Linux, Taube recognizes runs from the previous boot by the host identifier recorded at their start. For older records it checks the local system journal. If it can't verify where a run came from, the run keeps its recorded status.

## How both commands load the session

Both commands start a fresh adapter for the same target in the same working directory and load the conversation there. The source record and its journal stay as they are. You get a new run:

- `sessionId` is the new Taube ID. Use it for the next follow-up.
- `resumedFromSessionId` is the Taube ID of the source run.
- `acpSessionId` is the same for both.

The new journal starts with the new prompt.

### What has to be in place

- **Working directory.** The original one must still exist. Restore it first if a reboot removed it.
- **Native session.** The adapter must still have it. Taube uses `session/load` if the adapter advertises `loadSession`, otherwise `session/resume` if that is advertised.
- **Dispatcher.** The default is the current dispatcher, the same as `--mine`. Use `--dispatcher ID` to select another one.
- **Lock.** Only one resume or continue can run at a time per target and native session ID in a Taube home. The operating system releases the lock when the runner exits, also after a crash. The filesystem must support SQLite locking.

[**Experimental**](remote-hosts.md#remote-hosts). For a run on a remote host, add the `--host NAME` from its receipt. The remote host owns the record and loads the session.

### If Taube can't identify the caller

Try without caller flags first. If you get `caller_required` or `caller_ambiguous`, retry with `--caller-harness NAME --caller-session-id ID`. If the source run uses the dispatcher derived from such a pair, use the same pair again to select it. If it uses another dispatcher, add `--dispatcher ID`. See [caller and dispatcher rules](cli.md#identify-the-calling-conversation).

The new record has the caller and process directory of the follow-up. Read `caller` and `dispatcherCwd` with `taube sessions list`.

### You always get the latest state

The adapter loads its latest state. You can't go back to an earlier point with an older Taube ID: Taube checks its local records and rejects a run that already has a newer continuation.

If loading fails, the attempt ends. Taube doesn't start a fresh conversation, and you can try the source run again. If a run fails after the session was loaded, use `sessions continue` with the Taube ID of that failed run.

### Model and effort

Taube restores the last confirmed model and effort of the source run before it sends the prompt. The model comes first, because it can change which effort values are available. If the adapter can't restore and confirm a saved value, Taube reports the error and ends the run before the prompt. Settings that were never confirmed use the values the adapter loads.

If a restoration failed or was interrupted, `sessions continue` tries the original goal in `selection.requested` again. `selection.confirmed` shows what the adapter last reported. Once a turn has started, `sessions continue` uses the last confirmed values of that run.

Some adapters leave out the selection data on load. Taube can then use a configuration option ID that was advertised earlier for the same native session. The adapter must confirm the selection in its response or in a session update. Older records may have no option IDs. If there is neither a usable setter nor a confirmation of the saved value, the run ends before the prompt.

Codex can report a model mismatch while loading or at the start of the reply. If Taube recognizes the notice, it goes to stderr and to `warnings`, not into the answer. Check `selection.confirmed` before you act on it.

The same rules apply when `dispatch --session` or `dispatch --alias` loads a finished run. See [model and effort selection](cli.md#choose-a-model-and-effort) for the JSON fields.

### Permissions

The new run inherits the permission mode of the source run. Older records without a saved mode use `deny`. Override it with `--permission-mode deny` or `--permission-mode caller`.
