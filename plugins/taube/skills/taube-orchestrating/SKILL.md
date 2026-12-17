---
name: taube-orchestrating
description: Coordinate a task across several Taube agents. Use when asked to orchestrate agents, split implementation work into parallel jobs, or collect and verify their contributions to one deliverable.
---

# Orchestrate agents with Taube

Use [taube-dispatch](../taube-dispatch/SKILL.md) for each job’s launch, permission handling and result collection. Use [taube-cross-family-review](../taube-cross-family-review/SKILL.md) for an independent review. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Own dispatch, waits, fix rounds and integration. The user steers the work in chat.

## Split the task

Identify dependencies. Batch independent jobs and give each writer distinct files or an isolated worktree. Schedule dependent jobs after their inputs are ready.
Write one self-contained brief per job. Name the Git ref to read, owned files, expected output and acceptance checks. For example, pin a base commit and ask the reader to inspect `git show COMMIT:path`.

## Start the batch

For detached JSON workflows, use the [detached workflow supervision playbook](../taube-workflow/SKILL.md#supervise-detached-workflows).

Use `taube surfaces --models --cwd DIR` to choose available targets, model IDs and supported efforts. Read `installedVersion` and `latestVersion` when comparing adapter versions. Missing values mean the version is unknown.
[**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

To spread jobs over configured SSH hosts on request, add `--host auto` and `--repo URL --ref REF` in place of `--cwd` to each positional dispatch, with permission mode `deny`. `--host auto` does not spread a `--group` dispatch. Pass the receipt’s `host` as `--host NAME` and wait once per host.

Use one Taube home and dispatcher for the batch. If Grok supplied `GROK_SESSION_ID` and no dispatcher is set, run `export TAUBE_DISPATCHER="grok:$GROK_SESSION_ID"` before the first dispatch and keep it set for waits and follow-ups. Start each job with a distinct request ID and save the receipt's session ID. For example:

```sh
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --detach --request-id api --prompt-file api.md
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --detach --request-id tests --prompt-file tests.md
```

Set permissions at launch. Unmatched requests follow the permission mode: the configured default, otherwise `deny`. Check it with `taube config list --effective --target ID`. Use `--permission-mode caller` for authorized decisions.
A bare `--allow KIND` grants the whole kind without a path check. Use a narrow `--allow execute:GLOB` for a known command. Follow-ups inherit allowances.
For each caller-mode receipt, immediately start `taube sessions permissions ID --wait --include-action --report-finished` using its session ID, original Taube home, caller identity, and dispatcher. Keep one wait active per run and handle whichever returns first. Inspect each action, then answer immediately with `taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel` under the caller’s policy. Re-arm the wait immediately after each answer or empty list. On `{"finished":true}`, collect the result. See [Answer a live permission request](https://github.com/lorenzh/taube/blob/main/plugins/taube/skills/taube-docs/references/cli.md#answer-a-live-permission-request).

For runs with caller tools, keep a separate `taube sessions wait ID --until-question` or `sessions watch` active alongside the permission wait. Service whichever request arrives first. Read `taube sessions questions ID` and answer the exact question ID under the original caller identity and dispatcher. An answer supplies no tool approval. If the callee needs both a decision and permission, answer each through its own command. Keep the final-result wait active and re-arm the question wait after settlement. For a workflow, use `taube workflow questions RUN --wait` to identify the step and session. Use the receipt’s host for remote session commands.

A pending question occupies the callee’s execution slot. A confirmed interrupt of its originating turn closes an unanswered question. Check the question history and turn delivery before retrying an answer after an interrupt. If a reply receipt is lost, check question history and retry the identical answer and attachments under the same caller identity. A committed reply keeps its receipt. A closed question awaiting recovery cannot accept a new answer. With no explicit deadline a question expires after five minutes. An explicit deadline applies the recommendation only while the owning runner is alive. Brief and progress availability are reported per session.

Collect the completed run or batch:

```sh
taube sessions wait --request-id api --request-id tests --include-result
```


## Verify and integrate

Wait follows the newest run from any run ID or request ID, including a failed follow-up superseded by a retry. Use `--exact` to inspect the selected run.
Read each returned `id`, run-local `turnNumber`, and `followedFrom` when present. Check status and exit code before using the reply.
Report the adapter selection from `selection.confirmed` and the concrete `reportedModel` when recorded. Leave unknown values unknown.
To explain delays, read run `timing`. `firstOutputAt` marks the first output of the run. `permissionWaitMs` measures time with a pending permission. `queueWaitMs` sums queue delays for delivered messages.

Check each result against its brief and inspect the actual changes. Before retrying a failed job, read `taube sessions turns ID` for that run and recover any usable reply.
If a running job heads the wrong way, redirect it with `taube sessions send ID --interrupt --prompt-file correction.md`. It keeps the agent's context; do not stop and redispatch. Taube takes the interrupting dispatcher from `TAUBE_DISPATCHER`, otherwise from the caller's default, never from `--dispatcher`. If the batch uses an explicit `--dispatcher ID`, run the interrupt with `TAUBE_DISPATCHER=ID`; any other actor gets `not_owner`. On `forced_stop` (exit 2), run the printed `next` command with the same dispatcher and host.
Send a concrete finding back to its author with `taube dispatch --session ID --detach --request-id NAME --prompt-file finding.md`. Use the latest finished run ID and a fresh request name. For a remote job, add `--host NAME --permission-mode deny`.
Wait for the fixes, verify them, then integrate the contributions and run the combined acceptance checks. Report results and unresolved findings.
