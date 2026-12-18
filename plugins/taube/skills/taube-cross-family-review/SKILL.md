---
name: taube-cross-family-review
description: Review an implementation with a Taube agent from another model family. Use when asked for a cross-family review, an independent review by the other family, or a fix and re-review in the original conversations.
---

# Review across model families with Taube

Use [taube-dispatch](../taube-dispatch/SKILL.md) to start the reviewer, service its permission requests and collect the verdict. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Keep the implementation and review in separate conversations. Start, wait for and collect every round on the user's behalf.

## Select the reviewer

[**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

Read the implementation run's `selection.confirmed` and its concrete `reportedModel` when available. Use these records to establish the family. If the family is unknown, resolve it with the user.
Run `taube surfaces --models --cwd DIR`. Choose an available model from a different family and a supported effort. Check `installedVersion` and `latestVersion` if adapter capabilities differ.
If no suitable reviewer is available, report the missing family.

## Request an independent review

Give the reviewer the base and head revisions, acceptance criteria, verification commands and a read-only brief. Ask for findings with a location, observed behavior and evidence, or an explicit clean verdict.
If Grok supplied `GROK_SESSION_ID` and no dispatcher is set, run `export TAUBE_DISPATCHER="grok:$GROK_SESSION_ID"` before dispatch and keep it set for waits and follow-ups.
In the original Taube home and dispatcher scope, launch a fresh conversation and save its ID:

```sh
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --detach --request-id review-1 --prompt-file review.md
```

Before launch, run `taube config list --effective --target ID --output json`. Configured allowances and session mode apply even with `--permission-mode deny`, and CLI flags cannot remove allowances. For a read-only review, `allow` may contain only read, search, think or fetch, plus narrow verification commands. Override a configured write session mode such as `acceptEdits` with an advertised read-only `--session-mode ID`. If the config still grants writes, report it and ask the user before launch.
Pass `--permission-mode deny`, or `--permission-mode caller` when the caller can decide. A configured default can otherwise set `caller`.
Grant only authorized operations. A bare `--allow KIND` covers the whole kind without a path check. Prefer a narrow `--allow execute:GLOB` for a verification command. Follow-ups inherit allowances.
For each caller-mode receipt, immediately start `taube sessions permissions ID --wait --include-action --report-finished` using its session ID, original Taube home, caller identity, and dispatcher. Keep one wait active per run and handle whichever returns first. Inspect each action, then answer immediately with `taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel` under the caller’s policy. Re-arm the wait immediately after each answer or empty list. On `{"finished":true}`, collect the result. See [Answer a live permission request](https://github.com/lorenzh/taube/blob/main/plugins/taube/skills/taube-docs/references/cli.md#answer-a-live-permission-request).

Collect the completed run or batch:

```sh
taube sessions wait --request-id review-1 --include-result
```


Check status, exit code and the reviewer's recorded model evidence. Confirm the families differ before attributing an independent verdict.
Wait follows the newest run from any run ID or request ID, including a failed follow-up superseded by a retry. Read the returned `id`, run-local `turnNumber` and optional `followedFrom`. Use `--exact` for the originally selected run.
If a run's receipt has a `host`, pass `--host NAME` on its waits and follow-ups. Add `--permission-mode deny` to each remote `dispatch --session` follow-up; a configured `caller` default otherwise rejects it.
If a run failed, inspect `taube sessions turns ID` (with `--host NAME` for a remote run) and recover any completed reply before retrying.
Use the run `timing` in `taube sessions wait` output to explain delays. `firstOutputAt` marks the first output of the run, `permissionWaitMs` measures time with a pending permission and `queueWaitMs` sums waits for delivered queued messages.

## Fix and re-review

Verify findings against the reviewed revision. Send actionable findings and their evidence to the implementation agent's latest finished run. If the user owns the implementation conversation, return the findings there.
For a Taube implementation run, use `taube dispatch --session ID --detach --request-id NAME --prompt-file findings.md` and wait for its result.
Give the original reviewer the resulting revision, fix evidence and open findings using the same follow-up command with the reviewer's latest ID and a fresh request name.
Wait for the re-review. Check the fixes and regressions introduced by them. Keep the new run ID from each round. Stop on a verified clean verdict, a blocker or the agreed review limit.
Report the reviewed revision, verified findings, checks and any remaining open points.
