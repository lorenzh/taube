# Resume a native session

Use the Taube ID of a completed run or its dispatcher-scoped request ID.

```sh
taube sessions resume "$session_id" --prompt "Run the second check."
taube sessions resume --dispatcher review --request-id first-check --prompt-file next.txt --output json
```

With no prompt flag, Taube reads the instruction from stdin. Resume uses the current dispatcher unless you specify `--dispatcher`.

Taube starts a fresh adapter for the original target in the original working directory. The adapter must advertise `loadSession` and retain the native session. The JSON result contains the new Taube `sessionId`, the source’s Taube ID in `resumedFromSessionId`, and their shared `acpSessionId`. Its journal starts with the new prompt. Use the new Taube ID for the next resume.

ACP loads the adapter’s latest state. An earlier Taube ID cannot restore a historical checkpoint. Taube checks its local records and rejects a superseded source. A failed load leaves the source eligible for another attempt. If a continuation fails or stops after attaching, its native state may have changed. Start a fresh dispatch in that case.

Resume prompts use the native session state supplied by the adapter. Model and permission settings after loading depend on that adapter.

Each Taube home permits one resume at a time for a target and native session ID. The operating system releases the lock when the runner exits, including after a crash. This lock requires a filesystem that supports SQLite locking.
