---
name: taube-collect
description: Collect results and check progress for existing Taube jobs. Use when asked to collect Taube results, run Taube collect, check what the Taube agents returned, find which Taube jobs are finished or pending, or wait for the next Taube result. German examples include „Taube-Ergebnisse einsammeln“, „Taube-Jobs abholen“ and „Was haben die Taube-Agenten geliefert?“
---

# Collect Taube results

**Return every selected job that has already finished. If all selected jobs are running, wait for the first completion.**

Use the Taube CLI to read existing jobs. Preserve the Taube home, scope and selected IDs between listing and waiting.

## Select the jobs

1. Locate the CLI with `command -v taube`. Check `taube --version` and read `taube sessions wait --help`. Check for `--any`, `--include-result` and `--exact`. If the CLI is missing or lacks any of these flags, check `npx --yes @losoft/taube@latest sessions wait --help`. Use the compatible invocation throughout. If neither works, report the CLI error or missing flags.
2. Use the same Taube home as the original dispatch for every call. For a custom store, set `LOSOFT_TAUBE_HOME` to its absolute path. Use `taube --print-home` to confirm the path when available. Select a scope before listing jobs.
   - For the current dispatcher, run `taube sessions --mine`. For another dispatcher, use its recorded `--dispatcher ID`. This includes `NAME:ID` when the strict caller fallback supplied the dispatcher.
   - To collect one conversation across dispatchers, use `--caller-harness NAME --caller-session-id ID` on `sessions list`, `sessions wait`, and `sessions turns`. Use dispatcher scope when waiting for a request ID to register.
   - If the registration receipt shows a null dispatcher, use `--all` with the known Taube session IDs for wait and turns. If the scope is unknown, ask for the dispatcher or session IDs from the original dispatch.
   - If a receipt or record has a `host`, that job lives on a remote host. Add `--host NAME` to every list, wait and turns call for it, and collect each host separately.
3. If you have the Taube session IDs, use those directly. Otherwise read the `sessions` array. If the caller specifies a batch or names jobs, select those jobs. Otherwise select jobs in the current scope. Match request names against `requestId` and use the matching Taube `id` values. On “collect the next one”, use the previous pending jobs and exclude results already reported for that batch. If the list is empty or no jobs match, report that and stop.

Done when the selected Taube IDs and scope are known, or the CLI reports why they cannot be resolved.

## Collect one batch of results

Pass **all selected IDs**, including finished jobs, to a single wait. Use `--exact` to collect each selected run even if a later retry has finished. For example, with two IDs from the list:

```sh
taube sessions wait --mine --exact --any --include-result "$first_id" "$second_id"
```

For caller-scoped collection, replace `--mine` in the example with `--caller-harness NAME --caller-session-id ID`.

To save answers as files, add `--result-file PATH` for one run or `--result-dir DIR` for several. For a remote job, add these to the wait with `--host NAME`. It is the only way to save the answer of a detached remote dispatch.

The wait reads the current state on entry. If a job finished between listing and waiting, it returns immediately. Otherwise leave the wait open until a selected job finishes. Return all records in that snapshot. Keep `pendingSessionIds` and any `pendingRequestIds` for the caller’s next collection.

Done when the wait returns a snapshot or a concrete error.

## Report what the agent returned

For each record, give the Taube ID, request name when present, target, status and exit code. For a failed or interrupted job, include its `error` when present. Include any recorded `failure.code`, `failure.toolKind`, `failure.toolName`, and `failure.toolTitle` for a failed job. An interrupted job can have an unknown exit code. If the record has an `interrupted` list, report which turns an interrupt ended and by which dispatcher.

- `result.source` is `final` — report `result.text` as the final assistant message.
- `result.source` is `transcript` — label `result.text` as a transcript of the latest completed turn. It can include progress messages.
- `result` is `null` — report the outcome and that no completed answer is available. If the caller needs details, use `taube sessions turns ID` in the same scope.

Done when the caller has each returned result and the IDs still pending.
