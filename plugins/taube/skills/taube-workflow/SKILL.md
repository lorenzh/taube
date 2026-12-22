---
name: taube-workflow
description: Author and run Taube JSON workflows. Use when several dispatches depend on earlier results, items need parallel verification, or a review and fix cycle needs a bounded loop.
---

# Author a workflow

Use [taube-orchestrating](../taube-orchestrating/SKILL.md) for manually coordinated jobs and [taube-dispatch](../taube-dispatch/SKILL.md) for a single agent run. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Read the [workflow reference](../taube-docs/references/workflow.md). Choose inputs, an observable output, installed targets and the smallest grants the task needs. Use an absolute workflow filename when authoring outside the execution directory. Bound loops, spreads and dispatch attempts, including schema corrections.

Check `taube surfaces --caller`. Run examples that omit the caller flags assume a detected conversation. If detection fails or is ambiguous, add `--caller-harness NAME --caller-session-id ID` together to each `workflow run`, including `--stub`. Keep the actual caller pair for `workflow permissions`, `workflow questions`, `workflow decision` and caller-mode `workflow continue`. Omit both flags when detected.

## Save a reusable workflow

> “I'll want to do this again.”

Save a named workflow when the roles, checks and stopping rules should stay consistent. For occasional work with changing roles or requirements, keep a short brief and [coordinate the jobs directly](../taube-orchestrating/SKILL.md). Reuse choices the user has made. Ask only for a decision that affects access, conversation independence, the round budget or model cost.

Use the [bounded discussion example](../taube-docs/references/examples/bounded-discussion.json) and [role settings guide](../taube-docs/references/workflow.md#configure-roles). Check that its role defaults fit the installed adapters. Pin selections the task depends on and expose settings the caller can safely override. In the example, the mediator's target is pinned, the participants' targets have defaults, and the decision topic is run input. Preserve any required differences between roles when overriding their targets.

With Taube 0.9.0+, save the example as `.taube/workflows/bounded-discussion.json` in the invocation project. The short name follows the hyphenated grammar in [Discover and configure workflows](#discover-and-configure-workflows). From that project, try the commands below with your execution directory. Use the same input and setting overrides for validation and execution. Follow [Validate and run](#validate-and-run) for a stub check and live confirmation.

```sh
taube workflow show bounded-discussion
taube workflow validate bounded-discussion --cwd DIR --input 'topic=Should we keep both output formats?'
taube workflow run bounded-discussion --cwd DIR --input 'topic=Should we keep both output formats?'
```

Check the installed command and feature support first. Older strict validators reject metadata, settings and focused follow-up fields. Use supported direct dispatches when those features are unavailable, or explain the 0.9.0 requirement. A passing stub checks control flow. Live launcher or mode availability and model selection still need confirmation. If a mapping is untrusted, use a compatible launcher within the existing grants.

Return the workflow location, settings the caller can override and the checked output from the run. Distinguish replies received, engine completion and the application result, such as a discussion exhausting its rounds with a decision still open. If a fallback recovered an answer, report how it was obtained and which checks remain open.

## Choose conversation ownership

Before generating or starting a loop, summarize the user's explicit conversation choices by prompt step. Treat repeated appearances of a role as separate decisions, even within one round.

For unresolved steps, determine which [conversation policies](../taube-docs/references/workflow.md#conversation-ownership) are legal. Apply a sole legal choice directly. If an explicit request is illegal, explain the constraint. Ask one concrete question naming every step that still needs a decision and offering only its legal options: start fresh each iteration, continue its own conversation, or continue a named earlier step. Use fully specified legal choices without asking again. Record each choice with the corresponding v1 prompt fields. Wait for the answer before drafting or launching the workflow. Preserve every explicitly required agent. For example, if a Codex step is asked to reuse a Claude conversation, explain that the conversation belongs to Claude and ask whether Codex should start fresh each round or continue its own earlier rounds.

Keep a blind verifier fresh and pass its findings explicitly to the original implementer's follow-up. For two reviews, ask whether the second should give an independent opinion or recheck in the first review's conversation when that choice is unresolved. In a moderated debate, preserve separate reviewer and mediator conversations across rounds when requested and legal.

With Taube 0.9.0+, use `followUpPrompt` for a step that can continue a conversation. Keep the opening brief and current task state in `prompt`. Write the new finding and requested action in `followUpPrompt`. A fresh blind verifier always receives its full brief. An earlier-step continuation can use the focused message in round one, while a self-continuing step uses its opening brief on its first execution. See the [implement, verify and repair example](../taube-docs/references/examples/review-ownership.json).

Let the workflow confirm the ACP conversation and effective permissions before sending. If history is lost, surface the continuation failure. Resolve uncertain delivery before repeating work. Keep response schemas declared so the workflow validates every reply.

## Validate and run

1. Run `taube workflow validate FILE --cwd DIR` with the inputs and grants intended for execution. For caller mode, validate with `--permission-mode caller` and add `--detach` only when running. Leave identity flags off validation. Resolve each reported problem. Exit 2 includes invalid workflows, inputs and usage errors. Check `problems[].rule` for `usage`. Discovery failures and repeated single-value options exit 1.
2. Run `taube workflow run FILE --cwd DIR --stub REPLIES.json`. Check the output, including empty inputs, joins and loop termination where applicable.
3. Run the same command with the authorized grants and without the stub. Inspect the result and use the run ID for the journal or step values.

For standalone dispatches, follow the [job recommendations](../taube-docs/references/permissions.md#choose-a-session-mode-and-a-permission-mode). Local writers in separate worktrees use Claude `auto` or Codex `agent` with `caller`. Reviews use Claude `plan` or Codex `read-only` with `deny`.

Workflow steps use edit-mode mappings instead. Keep reviews `readOnly: true`, which disables edits and caller approvals even in a caller-mode run. For authorized writers use an isolated worktree and `--accept-edits` when needed. Add caller mode only with an active supervisor. Check each dispatched session's `sessionMode.applied` against `sessionMode.requested`. Report mismatches and stop dependent work if the requested mode is unconfirmed.

Stub execution checks control flow with zero dispatches and skips launcher-mode checks. Standalone validation checks the default edits-off mode and any stricter read-only steps. Installed Grok Build lacks a trusted edits-off mapping. Use a managed or registry-installed Claude or Codex adapter for read-only steps. Dynamic children can force read-only access for any target in the outer allowlist.

For an implementation-to-review handoff, use an isolated checkout of the exact commit as the run's execution directory or supply minimal numbered source excerpts from the pin. Pass check results for that full commit. Set `readOnly: true` and ask Claude to inspect with native Read, Glob and Grep only. Codex can use sandboxed read commands. Keep the same constraints on follow-ups and ask the reviewer to name missing evidence. A successful implementation can still be awaiting review if the run ends before a verdict. See the [pinned review example and verification steps](../taube-docs/references/workflow.md#pinned-review).

## Supervise detached workflows

Caller mode requires `--detach`. For two validated workflows, launch each independently with `taube workflow run FILE --cwd DIR --detach --permission-mode caller`. Save each receipt’s `runId` as `RUN` in its own branch. Keep the initiating caller active in the same Taube home and conversation. Use the implicit launching dispatcher or `--dispatcher "$RUN"` for workflow requests. A receipt alone cannot transfer permission authority or wake an idle caller.

As each receipt arrives, start [independent waits](../taube-docs/references/workflow.md#supervise-detached-workflows) concurrently. Always collect completion. Watch permissions in caller mode, questions when the step supports `ask_caller`, and decisions when the workflow can return one.

```sh
taube workflow wait "$RUN"
taube workflow permissions "$RUN" --wait --include-action
taube workflow questions "$RUN" --wait
taube workflow decision "$RUN" --wait
```

- Match each permission to its run, step, session and request. For shell actions require `inspection: "complete"` and verify the command and directory in `action`. Never grant from a preview. Before expiry, use `taube sessions permission "$ID" "$REQUEST_ID" --dispatcher "$RUN" --option "$OPTION_ID"` for an authorized option or replace the option with `--cancel` for unclear or unauthorized actions. On `permission_channel_unavailable`, retry on the runner host with the same home and loopback access.
- For a live question use the returned session and question IDs, for example `taube sessions answer "$ID" --question-id "$QID" --text "Keep the parser" --dispatcher "$RUN"`. Check [caller tool availability](../taube-docs/references/permissions.md#answer-a-caller-question). The native Codex profile excludes workflow steps.
- Re-arm each live waiter after answering or a 15-second empty timeout. Check status on unexpectedly immediate empty responses and report persistent faults. Keep the other waits active. On `observation_failed`, retry the completion wait with write access to the workflow store before reporting an outcome.
- At completion, close that run’s live permission and question waits, reconcile responses in flight and collect its decision. Keep supervising the other run.

### Collect both outcomes

Suppose A pauses for an edit and B completes after executing `review`. B’s output is `{"status":"needs_decision","decision":{"step":"review","question":"Which change should we retain?"}}`. Use an executed step path and a nonempty question. Present B’s run ID, step and question immediately. Save the user’s choice for the next run’s input, then use `taube workflow decision "$RUN" --ack "$DECISION_ID"` with B’s `decision.id`. Reconnect with `--wait` to recover a pending decision. Acknowledgement grants no permission.

While B awaits the user, handle A’s edit under the existing authorization. Verify its terminal output and artifact independently.

For a recoverable preparation coverage rejection, report the gate and exact difference, such as “Consumer coverage expected issue IDs [41, 42] and returned [41, 42, 43, 44]. Feasibility was skipped.” Preserve the accepted owner draft, remove unrelated deliverables and resume the missing checks within the authorization already given. Verify engine status, workflow-specific outcome and the worktree or artifact before marking a task ready. Inspect preserved work before retrying a failed run.

For an explicit launch-only request, label the receipt as a registration handoff and include the run ID and collection instructions. Before starting a caller-mode handoff, establish how the original dispatcher will keep receiving and answering requests. If that supervision is unavailable, explain the constraint and obtain an authorized alternative before launch.

## Inspect, stop and continue a run

```sh
taube workflow watch --once --mine
taube workflow watch --id "$RUN"
taube workflow status "$RUN" --values
taube workflow journal "$RUN" --tail 20
```

Check the [watch summary](../taube-docs/references/workflow.md#collect-results) for effective budgets, observed harnesses and `journalEpoch`. For an authorized stop use `taube workflow stop "$RUN" --epoch "$EPOCH"` with the observed `journalEpoch` or status `epoch`. On `stale: true`, inspect the successor and reassess authorization before stopping it.

For a failed or interrupted run, check partial work, prompt delivery and remaining budgets. Resolve uncertain delivery first. Run `taube workflow continue "$RUN"` in the original caller context and supervise the new epoch. It restores the saved definition and settings. Completed workflows require a new run.

## Discover and configure workflows

In a plain shell at a repository root, use two unused filenames and replace `workflow-demo` with your shell session ID. In a detected conversation omit both caller flags.

```sh
personal="$(taube --print-home)/workflows"
mkdir -p "$personal" .taube/workflows
printf '%s\n' '{"version":1,"description":"Personal answer","steps":{"answer":{"transform":"42"}}}' > "$personal/return-answer.json"
printf '%s\n' '{"version":1,"name":"double-number","description":"Double a number","inputs":{"n":"number"},"steps":{"twice":{"transform":"$inputs.n * 2"}}}' > .taube/workflows/double-number.json
taube workflow list
taube workflow show double-number --json
taube workflow validate double-number --input n=21
taube workflow run return-answer --caller-harness shell --caller-session-id workflow-demo
taube workflow run double-number --input n=21 --caller-harness shell --caller-session-id workflow-demo
```

Use lowercase ASCII words separated by single hyphens for new workflow names. Step IDs and expression identifiers follow their existing rules. Short names search the invocation project before the effective Taube home. Outside Git the invocation directory acts as the project. Check shadowed sources with `taube workflow show NAME`. Use `taube workflow run './flows/my-task.json'` for filenames outside the short-name grammar. An explicit `name` must match the filename without `.json`. Existing names with underscores still work. To rename a workflow, rename the file, update its optional `name` field if present, and update callers that use its old short name or path.

With Taube 0.9.0+, pin agent, model or effort with a literal, or reference a matching top-level setting. For example, declare `"settings":{"review.effort":{"type":"effort","default":"medium"}}` and set the prompt’s `"effort":{"$setting":"review.effort"}`. Use `"required":true` in place of a default to require a value. Pass `--set review.effort=high` to both validate and run. Keep `--input` for workflow data. Inspect unverified selections against the effective adapter’s advertised IDs. Continuation restores saved settings.
