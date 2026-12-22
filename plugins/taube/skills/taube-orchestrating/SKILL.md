---
name: taube-orchestrating
description: Coordinate a task across several Taube agents. Use when asked to work on independent pieces at once, implement and independently check a change, compare opinions to make a decision, or collect and verify several contributions.
---

# Orchestrate agents with Taube

Use [taube-dispatch](../taube-dispatch/SKILL.md) for each job’s launch, permission handling and result collection. Use [taube-cross-family-review](../taube-cross-family-review/SKILL.md) for an independent review. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Own dispatch, waits, fix rounds and integration. The user steers the work in chat.

## Find a playbook

| What the user wants | Start here |
| --- | --- |
| Get findings from one person | [Investigate one question](../taube-dispatch/SKILL.md#investigate-one-question) |
| Work on independent pieces at once | [Work in parallel](#work-in-parallel) |
| Get a change and an independent check | [Implement and verify](#implement-and-verify) |
| Compare opinions and make a decision | [Compare independent opinions](#compare-independent-opinions) |
| Do the same job again later | [Save a reusable workflow](../taube-workflow/SKILL.md#save-a-reusable-workflow) |

Choose routine defaults from installed capabilities and reuse decisions already made. Share only the context each role needs. For a detached workflow, follow [Supervise detached workflows](../taube-workflow/SKILL.md#supervise-detached-workflows) and check the run result and its application output before reporting success.

## Work in parallel

> “Can these independent pieces proceed together?”

Run independent jobs together so each can make progress while the others run. Give writers separate ownership and isolate overlapping edits in worktrees. If one piece needs another's output or the same edits must be applied in a particular order, run those jobs sequentially. Ask about edit authority or integration ownership only when it is unclear and changes what can be done.

Use the [parallel jobs guide](../taube-docs/references/parallel-jobs.md) and the [fan-out verification example](../taube-docs/references/examples/verify-sections.json). Name who will integrate and run the combined checks before launch. Return the integrated result where authorized, with the combined checks and any remaining conflicts or unmerged work.

## Implement and verify

> “Implement this and have someone else check it.”

Send the change to a fresh verifier with the acceptance criteria and the material needed for a blind check. This gives the user a second judgment without anchoring it to earlier findings. When the task is to verify known fixes, continue the earlier verifier with the changes to recheck. If both choices fit and the user has left the purpose open, ask which they want. Ask about edits only if the scope of authorization is unclear.

Send concrete findings back to the original implementer's conversation. Follow the [conversation policy](../taube-workflow/SKILL.md#choose-conversation-ownership) for loops and see [implement, verify and repair](../taube-docs/references/examples/review-ownership.json). Return the checked change, checks actually run and any remaining findings. A repair made at the round limit still needs verification.

## Compare independent opinions

> “Get two independent opinions and help me decide.”

Start with two fresh conversations using the same question and decision criteria. Compare the evidence after both replies. A single pass is usually enough when the evidence points to the same decision. Offer a bounded discussion when another exchange could resolve a material disagreement. Ask about extra rounds and model cost only when the user has yet to authorize a consequential expansion.

Keep the two participants and mediator in separate conversations. Have the mediator identify the decision-bearing open points and send those points back to each participant for the next round. Agree on a stopping condition and a round cap before starting. Use the [conversation policy](../taube-workflow/SKILL.md#choose-conversation-ownership) and the [bounded discussion example](../taube-docs/references/examples/bounded-discussion.json).

Check the recommendation against the evidence and criteria. Return the decision or recommendation, the reason discussion ended and the differences still open, even when the engine completed.

## Split the task

Identify dependencies. Batch independent jobs and give each writer distinct files or an isolated worktree. Schedule dependent jobs after their inputs are ready.
Write one self-contained brief per job. Name the Git ref to read, owned files, expected output and acceptance checks. For example, pin a base commit and ask the reader to inspect `git show COMMIT:path`.

## Start the batch

For detached JSON workflows, use the [detached workflow supervision playbook](../taube-workflow/SKILL.md#supervise-detached-workflows).

Use `taube surfaces --models --cwd DIR` to choose available targets, model IDs and supported efforts. Read `installedVersion` and `latestVersion` when comparing adapter versions. Missing values mean the version is unknown.
[**Experimental**](../taube-docs/references/remote-hosts.md#remote-hosts). Choose remote execution only when the user explicitly requests it. Report failures as failures of the experimental remote-host feature. Use the receipt’s `host` for subsequent operations and keep follow-ups on that host.

For remote discovery, read `hosts[]` in `taube surfaces` and report usable hosts and targets. For `probeStatus: "skipped"`, give the host name and its `fix` to the user. For example, ask them to run `taube hosts connect berry` in a terminal. Never start a connection that would prompt for a passphrase, password or host key. Obtain consent before `taube hosts check NAME --install` or any remote adapter install.

Discovery grants no permission to spread jobs. Only on explicit request, use `--host NAME` or a positional target with `--host auto` and `--permission-mode deny`. Follow the receipt’s `host` on every subsequent command. Use `taube surfaces --host local` for local-only discovery. For a remote target, verify the advertised modes and models with `taube surfaces TARGET --models --host NAME --cwd DIR` in a trusted receiver directory.

For [automatic placement](../taube-docs/references/remote-hosts.md#choose-a-host), confirm each candidate may receive the work. Remote candidates need an approved connection or an authorized `autoConnect` policy. Without labels, local can win. Dispatch separately with distinct request IDs and wait once per host. A group runs together on one named host.

Choose an existing receiver checkout with `--cwd DIR --worktree` for isolated edits. To transfer approved history without publication, use `--repo-local DIR` on one named host per positional dispatch. Use `--repo URL --ref REF` only with approval to publish each run branch, even for jobs with no new commits. Both transfers replace `--cwd` and `--worktree`. [Check delivery](../taube-docs/references/remote-hosts.md#deliver-a-branch) separately and confirm publication of any partial result before retrying a push.

Choose [modes by job](../taube-docs/references/permissions.md#choose-a-session-mode-and-a-permission-mode) from `taube surfaces TARGET --models`.

For local writers in separate worktrees, use Claude `--session-mode auto` or Codex `--session-mode agent` with `--permission-mode caller` and an authorized waiter. For read-only review or research, use Claude `plan` or Codex `read-only` with `--permission-mode deny --no-allow`. For human decisions, use an advertised `default` with `caller` and clear allowances. Grok Build has no session modes. Avoid `bypassPermissions` and `agent-full-access`.

After launch, compare `sessionMode.applied` with `sessionMode.requested` on each session record. If the requested mode differs or remains unconfirmed, report it and stop before relying on that mode or continuing dependent work.

Use one Taube home and dispatcher for the batch. For these local writer examples, set `mode` to the advertised writer mode and give each job its own worktree. If Grok supplied `GROK_SESSION_ID` and no dispatcher is set, run `export TAUBE_DISPATCHER="grok:$GROK_SESSION_ID"` before the first dispatch and keep it set for waits and follow-ups. Start each job with a distinct request ID and save the receipt's session ID. For example:

```sh
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --worktree --session-mode "$mode" --permission-mode caller --detach --request-id api --prompt-file api.md
taube dispatch "$target" --model "$model" --effort "$effort" --cwd "$dir" --worktree --session-mode "$mode" --permission-mode caller --detach --request-id tests --prompt-file tests.md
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

For an approved named receiver, `taube dispatch TARGET --host NAME --repo-local DIR --permission-mode deny --detach --request-id patch --prompt-file task.md` sends the selected commit and its history. Keep the same ID on retries. Local edits, submodules and LFS data stay behind. Wait for the session, inspect worktree.delivery and run `taube sessions fetch ID --host NAME --into DIR --json` to collect the pinned result. Review the returned localRef before merging. Treat partial results as incomplete work.
