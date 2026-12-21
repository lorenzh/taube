---
name: taube-workflow
description: Author and run Taube JSON workflows. Use when several dispatches depend on earlier results, items need parallel verification, or a review and fix cycle needs a bounded loop.
---

# Author a workflow

Use [taube-orchestrating](../taube-orchestrating/SKILL.md) for manually coordinated jobs and [taube-dispatch](../taube-dispatch/SKILL.md) for a single agent run. Use [taube-docs](../taube-docs/SKILL.md) for the bundled CLI and permissions references.

Read the [workflow reference](../taube-docs/references/workflow.md). Choose inputs, an observable output, installed targets and the smallest grants the task needs. Use an absolute workflow filename when authoring outside the execution directory. Bound loops, spreads and dispatch attempts, including schema corrections.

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

1. Run `taube workflow validate FILE --cwd DIR` with the inputs and grants intended for execution. Resolve each reported problem.
2. Run `taube workflow run FILE --cwd DIR --stub REPLIES.json`. Check the output, including empty inputs, joins and loop termination where applicable.
3. Run the same command with the authorized grants and without the stub. Inspect the result and use the run ID for the journal or step values.

For standalone dispatches, follow the [job recommendations](../taube-docs/references/permissions.md#choose-a-session-mode-and-a-permission-mode). Local writers in separate worktrees use Claude `auto` or Codex `agent` with `caller`. Reviews use Claude `plan` or Codex `read-only` with `deny`.

Workflow steps use edit-mode mappings instead. Keep reviews `readOnly: true`, which disables edits and caller approvals even in a caller-mode run. For authorized writers use an isolated worktree and `--accept-edits` when needed. Add caller mode only with an active supervisor. Check each dispatched session's `sessionMode.applied` against `sessionMode.requested`. Report mismatches and stop dependent work if the requested mode is unconfirmed.

Stub execution checks control flow with zero dispatches and skips launcher-mode checks. Standalone validation checks the default edits-off mode and any stricter read-only steps. Installed Grok Build lacks a trusted edits-off mapping. Use a managed or registry-installed Claude or Codex adapter for read-only steps. Dynamic children can force read-only access for any target in the outer allowlist.

For an implementation-to-review handoff, use an isolated checkout of the exact commit as the run's execution directory or supply minimal numbered source excerpts from the pin. Pass check results for that full commit. Set `readOnly: true` and ask Claude to inspect with native Read, Glob and Grep only. Codex can use sandboxed read commands. Keep the same constraints on follow-ups and ask the reviewer to name missing evidence. A successful implementation can still be awaiting review if the run ends before a verdict. See the [pinned review example and verification steps](../taube-docs/references/workflow.md#pinned-review).

## Supervise detached workflows

Caller mode requires `--detach`. Start the two validated workflows together in the same Taube home and caller context. In each launch branch, save the registration receipt and use its `runId` immediately. A receipt records registration.

```sh
# Start these as independent operations in your host.
taube workflow run "$file_a" --cwd "$dir" --detach --permission-mode caller
taube workflow run "$file_b" --cwd "$dir" --detach --permission-mode caller
```

For each receipt, attach both operations below concurrently, with `RUN` set to that receipt’s run ID. Keep one outstanding permission wait per run. Handle events from either workflow as they arrive. The completion waiter also collects results that were saved before it attached.

```sh
taube workflow wait "$RUN"
taube workflow permissions "$RUN" --wait
```

Keep the original dispatcher active in a host-supported foreground wait through terminal result processing or an acknowledged handoff. If the host cannot wake an idle caller, use its foreground wait and preserve the run and step identifiers for recovery. A receipt, log, or background command alone gives no assurance that a future request will be handled. If the observer disconnects, report a successful handoff only after a capable recipient acknowledges responsibility. Permission authority stays with the original caller identity. The workflow permission listing requires the run scope or the implicit launching dispatcher scope and matching caller host and conversation identity. A receipt cannot convey that authority.

The workflow waiter returns the step, session ID, request ID, expiry, action description and option IDs. When you need the structured action, look up the same pending request with `taube sessions permissions "$ID" --include-action --dispatcher "$RUN"`. Match the request ID and verify the action against the user’s authorization. Once you have verified the session and request IDs, cancel if the action is unclear or exceeds the user’s authorization. Use a verified option ID only when the user has authorized that specific action. Respond before expiry from the original caller context, using the run as dispatcher.

```sh
taube sessions permission "$ID" "$REQUEST_ID" --option "$OPTION_ID" --dispatcher "$RUN"
taube sessions permission "$ID" "$REQUEST_ID" --cancel --dispatcher "$RUN"
```

Choose one response. Re-arm `workflow permissions "$RUN" --wait` immediately after answering while completion is pending. The 15-second wait can return `{"requests":[]}` on timeout or after the workflow stops running. An idle run can take roughly four invocations per minute. After an ordinary timeout, re-arm immediately if completion is pending. For an unexpectedly immediate empty response, check `taube workflow status "$RUN"` before re-arming. If status confirms the run is active, re-arm once. If immediate empties recur while the run is active, or status reconciliation fails, surface the waiter fault and keep completion supervision active. Use event-driven waits without fixed sleep intervals or tight respawn loops.

When completion arrives, stop re-arming and close or cancel that run’s pending permission wait. If an answer is already in flight, collect it independently. Reconcile stale or closed requests against the terminal result and surface other waiter errors. Continue to handle the other run’s events while cleanup finishes. A completion waiter error leaves the terminal outcome unverified.

### Collect both outcomes

Suppose A pauses for a file edit and B finishes while that request is pending. B returns engine status `completed` and output `{"status":"needs_decision","decision":"Retain the parser change or the formatter change?"}`. Check the output and preserved work, then ask “Which should B retain, the parser change or the formatter change?” Deliver that outcome immediately. Keep supervising A. If its request matches an edit the user authorized, select the offered one-time option and re-arm the permission wait. When A returns engine status `completed` and output `{"status":"ready","artifact":"checked.txt"}`, inspect the artifact and report that the configuration check is ready. If application output calls for an already authorized next stage, continue that stage.

For a recoverable preparation coverage rejection, report the gate and exact difference, such as “Consumer coverage expected issue IDs [41, 42] and returned [41, 42, 43, 44]. Feasibility was skipped.” Preserve the accepted owner draft, remove unrelated deliverables and resume the missing checks within the authorization already given. Verify engine status, workflow-specific outcome and the worktree or artifact before marking a task ready. Inspect preserved work before retrying a failed run.

For an explicit launch-only request, label the receipt as a registration handoff and include the run ID and collection instructions. Before starting a caller-mode handoff, establish how the original dispatcher will keep receiving and answering requests. If that supervision is unavailable, explain the constraint and obtain an authorized alternative before launch.

## Discover and configure workflows

From a repository root, create a personal workflow and a project workflow, then inspect and run them.

```sh
personal="$(taube --print-home)/workflows"
mkdir -p "$personal" .taube/workflows
printf '%s\n' '{"version":1,"description":"Personal answer","steps":{"answer":{"transform":"42"}}}' > "$personal/return-answer.json"
printf '%s\n' '{"version":1,"name":"double-number","description":"Double a number","inputs":{"n":"number"},"steps":{"twice":{"transform":"$inputs.n * 2"}}}' > .taube/workflows/double-number.json
taube workflow list
taube workflow show double-number --json
taube workflow validate double-number --input n=21
taube workflow run return-answer
taube workflow run double-number --input n=21
```

Use lowercase ASCII words separated by single hyphens for new workflow names. Step IDs and expression identifiers follow their existing rules. Short names search the invocation project before the effective Taube home. Outside Git the invocation directory acts as the project. Check shadowed sources with `taube workflow show NAME`. Use `taube workflow run './flows/my-task.json'` for filenames outside the short-name grammar. An explicit `name` must match the filename without `.json`. Existing names with underscores still work. To rename a workflow, rename the file, update its optional `name` field if present, and update callers that use its old short name or path.

With Taube 0.9.0+, pin agent, model or effort with a literal, or reference a matching top-level setting. For example, declare `"settings":{"review.effort":{"type":"effort","default":"medium"}}` and set the prompt’s `"effort":{"$setting":"review.effort"}`. Use `"required":true` in place of a default to require a value. Pass `--set review.effort=high` to both validate and run. Keep `--input` for workflow data. Inspect unverified selections against the effective adapter’s advertised IDs. Continuation restores saved settings.
