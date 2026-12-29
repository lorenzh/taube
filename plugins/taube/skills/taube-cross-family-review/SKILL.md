---
name: taube-cross-family-review
description: Review an implementation with a Taube agent from another model family. Use when asked for a cross-family review, an independent review by the other family, or a fix and re-review in the original conversations.
---

# Review across model families with Taube

Use [taube-dispatch](../taube-dispatch/SKILL.md) to start the reviewer, service its permission requests and collect the verdict. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Keep the implementation and review in separate conversations. Start, wait for and collect every round on the user's behalf.

## Select the reviewer

[**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

For remote discovery, read `hosts[]` in `taube surfaces` and report usable hosts and targets. For `probeStatus: "skipped"`, give the host name and its `fix` to the user. For example, ask them to run `taube hosts connect berry` in a terminal. Never start a connection that would prompt for a passphrase, password or host key. Obtain consent before `taube hosts check NAME --install` or any remote adapter install.

Discovery grants no permission to spread jobs. Only on explicit request, use `--host NAME` or a positional target with `--host auto` and `--permission-mode deny`. Follow the receipt’s `host` on every subsequent command. Use `taube surfaces --host local` for local-only discovery. For a remote target, verify the advertised modes and models with `taube surfaces TARGET --models --host NAME --cwd DIR` in a trusted receiver directory.

For a remote review use `--cwd DIR` in a receiver checkout containing both revisions. To send approved committed history without publishing, replace `--cwd` with `--repo-local DIR --ref HEAD` on one named host and verify the base is in that history. Use `--repo URL --ref REF` only with approval to [publish a run branch](../taube-docs/references/remote-hosts.md#deliver-a-branch). Even a read-only review with no new commits pushes on completion. Confirm publication before retrying a partial result.

Read the implementation run's `selection.confirmed` and its concrete `reportedModel` when available. Use these records to establish the family. If the family is unknown, resolve it with the user.
Run `taube surfaces --models --cwd DIR`. Choose an available model from a different family and a supported effort. Check `installedVersion` and `latestVersion` if adapter capabilities differ.
If no suitable reviewer is available, report the missing family.

## Request an independent review

Give the reviewer the base and head revisions, acceptance criteria, verification commands and a read-only brief. Ask for findings with a location, observed behavior and evidence, or an explicit clean verdict.
If Grok supplied `GROK_SESSION_ID` and no dispatcher is set, run `export TAUBE_DISPATCHER="grok:$GROK_SESSION_ID"` before dispatch and keep it set for waits and follow-ups.
Check `taube config list --effective --target ID --output json`. For the reviewer, set `mode` to the advertised Claude `plan` or Codex `read-only` mode. Use `--permission-mode deny --no-allow` to cancel requests and clear configured allowances. If no read-only mode is available, report the limitation before launching. Grok Build has no session modes.

After launch, compare `sessionMode.applied` with `sessionMode.requested` on each session record. If the requested mode differs or remains unconfirmed, report it and stop before relying on that mode or continuing dependent work.

For a separate local implementation job in its own worktree, use Claude `auto` or Codex `agent` with `--permission-mode caller` and an authorized waiter. Keep the reviewer read-only. See [modes by job](../taube-docs/references/permissions.md#choose-a-session-mode-and-a-permission-mode).

Before a Claude `auto` dispatch, name each authorized outward action and its exact target in the brief. For repeated commands, use a narrow `--allow` for matching ACP requests. Claude denies classifier blocks without forwarding them to the caller. Tell the agent to stop and report a denial without a workaround. Codex `agent` can still ask to leave the workspace sandbox. Answer within 60 seconds.

For a local review, launch a fresh conversation in the original Taube home and dispatcher scope and save its ID.

```sh
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --session-mode "$mode" --permission-mode deny --no-allow --detach --request-id review-1 --prompt-file review.md
```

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
