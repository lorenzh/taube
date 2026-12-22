# Workflow reference

Write a JSON object with `version: 1`, a `steps` object keyed by step ID, and optional `name`, `description`, `settings`, `inputs`, `limits`, `define` and `output`. Steps run in the order their keys appear in the file. Step IDs match `[A-Za-z_][A-Za-z0-9_]*` and are unique throughout the file. Reserve inputs, item, index, round, state, `__proto__`, prototype, constructor, function names (including json and chunk) and all define names. Duplicate keys, built-in function names, reserved variables and dangerous object keys are rejected.

| Step | Fields and result |
| --- | --- |
| Prompt | `prompt`, `agent` for opening a conversation, and optional `model`, `effort`, `timeout`, `continue`, `followUpPrompt`, `schema`, `readOnly`. Returns text or schema-checked JSON. |
| Transform | `transform` evaluates one expression and returns its JSON value. |
| Loop | `repeat: {max, until?, state?}` with sibling `steps`. Returns `{count,done,last}` plus `state` when defined. |
| Dynamic workflow | `workflow` evaluates to `{steps,output?}`. Returns the output or its top-level step values. |

Choose exactly one step kind. Any step may have a `when` expression. A false or empty guard skips the step and leaves its value absent. Without explicit output, the result contains the executed top-level step values and omits skipped steps. Guards use JSONata truthiness: "false" is a nonempty string and true; zero, "", [], {}, null and an empty sequence are false. An array is true if any member is truthy.

## Expressions and replies

Declare an input as `"topic":"string"` or `"topic":{"type":"string","default":"links"}` inside `inputs`. Pass each supplied input once with `--input NAME=VALUE`. Numbers need finite JSON numbers, booleans take literal true or false, and json takes JSON text, for example `--input 'sections=["Usage"]'`. Validate checks declarations, defaults and supplied inputs; run also requires every input without a default.

JSONata expressions read earlier values as `$stepId` and inputs as `$inputs.topic`. Bare field names refer to the current element within a path or predicate. Write `[$review.findings[severity="high"]]` to preserve an array across zero, one or many matches. An empty sequence is valid within expressions but fails at a placeholder, transform, state or output boundary. JSON null is a value. A prompt interpolates `${expression}`; write `$${` for a literal opener. For a dollar immediately before a price, use `${'$' & $inputs.price}`; adding a dollar before the opener escapes it. Arrays of source lines join with newlines. Use a transform for complex placeholder syntax. Defines are function literals using parameters, locals, allowed built-ins and earlier defines. A define cannot reference itself, steps or workflow inputs. Evaluation is deterministic. Use `$json(value)` to render JSON and `$chunk(array,size)` with a positive integer size.

A reply schema has a single root type of object or array; type lists are supported only below the root. Supported keywords are `type enum const properties required additionalProperties items minItems maxItems minLength maxLength minimum maximum description`. Only the final top-level JSON answer counts. A failed schema check requests a correction in the same native conversation, charged against dispatch and schema-retry budgets. The default of two corrections permits up to three schema prompts for one execution, subject to the run budget.

## Parallel elements, rounds and conversations

Put `spread` on a prompt. The guard runs once before the spread. An empty sequence gives zero elements, a singleton gives one. A spread depending on a skipped value reports that dependency. Each prompt sees `$item` and zero-based `$index`. The join returns input-ordered `ok` entries with index, item, value, worktree and `errors` entries with index, item, error, worktree. Match records by item or stable ID. Default success requires all elements. Positive `minOk` fails an empty spread. Optional integer `maxItems` caps actual width before dispatch and narrows the static bound. Zero allows only empty input. A declaration above effective `limits.maxSpread` fails validation.

A repeat executes its body before testing `until`. In the loop body (including prompt placeholders), in `state.next` and in `until`, `$round` is the current one-based round. For example, `${$inputs.pages[$round - 1]}` inserts the corresponding page from an input array. Use `state: {"init":"{'seen': []}","next":"{'seen': $append($state.seen, $answer.id)}"}` inside `repeat`. A declared state requires both init and next, each returning an object. Each round and its next read the old object. New keys are allowed; keep every initial key. A step cannot read itself, a later step or values from a previous round. Carry history in state; use $exists on an earlier step that its guard may have skipped. The guard `until` sees the updated object. At exhaustion `done` is false unless the final guard succeeded. Outer steps read final body values through `$loop.last`. An inner loop without its own initializer inherits the enclosing state and returns it in its loop value.

## Conversation ownership

Choose a policy per prompt step. Two steps with the same role or agent can still have separate conversations.

| Policy | v1 step fragment |
| --- | --- |
| Fresh on every execution | `{"agent":"claude","prompt":"Review the current change independently."}` |
| Continue its own conversation | `{"agent":"claude","continue":"implement","prompt":"Implement the current requirements."}` |
| Continue an earlier step | `{"continue":"implement","prompt":"Address the verifier's findings."}` |

Place the self-continuing `implement` step inside a repeat. Its first execution opens a conversation and later executions retain its selections. Fresh and self-continuing prompts require `agent` and may set `model` and `effort`. Eligible outer prompts can use [typed settings](#configure-roles). An earlier-step continuation follows a reachable, compatible owner and must omit all three selection fields. To switch agents, open a fresh conversation and pass any needed context in the prompt.

Choose an owner that will have run before the follow-up. After a loop, a follow-up can name an inner prompt to use its latest conversation. A skipped owner with no previous conversation is unavailable. Treat lost history on a later turn as a failed continuity check. Spreads always open fresh conversations and cannot serve as continuation sources.

Each dynamic invocation has its own conversation scope. It inherits outer values and defines and shares run counters. Its prompts can open conversations only with targets declared by outer-file prompts. With no such steps, generated prompts cannot dispatch. Child IDs must avoid outer names in scope and all defines. A dynamic child can start one further child. Entering a third level fails with `limit_reached`. Continue cannot cross that boundary. Dynamic grants intersect at every level. The default is read-only and an inner false cannot widen an ancestor's grant. A stricter read-only follow-up requires the recorded adapter to confirm enforcement before delivery.

Pass findings in the receiving prompt, for example `${$verify}` in a follow-up to the implementer. Give an independent reviewer only the material needed for a blind review. For a recheck, continue the earlier reviewer and pass the changes to check. In a debate, self-continue each reviewer and the mediator separately, and pass their relevant outputs explicitly.

With Taube 0.9.0+, add a string `followUpPrompt` on a prompt step with a reachable `continue`. Older validators reject the field. Use `prompt` for the complete brief, including any current state the author explicitly supplies. Use `followUpPrompt` for the new information and action, for example `"Address the verifier's findings: ${$verify.instruction}"`. Taube chooses after the dispatch child establishes the ACP conversation, confirms the launcher and permissions, and checks applicable selections. A confirmed inherited conversation can use the focused message in round one. A new conversation uses the opening prompt. A step with only `prompt` sends it every time.

Taube validates every reply. For focused turns it can omit identical schema text already delivered in that conversation. Changed schemas and schema text with uncertain delivery are sent again. Schema corrections take precedence over both templates. A lost continuation fails. During `workflow continue`, Taube reconciles pending delivery before sending and resends schema text when earlier delivery is uncertain. Ambiguous delivery blocks replay of that prompt.

To check continuity, capture the outgoing ACP messages and conversation IDs across at least two iterations. Resumed turns share an ACP conversation ID, fresh turns get distinct IDs, and separate debate roles keep separate IDs. A follow-up can get a new Taube session-record ID. Stub runs check control flow only.

## Discover definitions

Run these commands from a repository root in a plain shell. Replace `workflow-demo` with a stable ID for this shell session. Check `taube surfaces --caller` first. If Taube detects your conversation, omit both caller flags from the examples to avoid `caller_conflict`.

These commands create two files. Choose unused names. The first file is personal. The second can travel with the project in Git.

```sh
personal="$(taube --print-home)/workflows"
mkdir -p "$personal" .taube/workflows
printf '%s\n' '{"version":1,"description":"Return the answer","steps":{"answer":{"transform":"42"}}}' > "$personal/return-answer.json"
printf '%s\n' '{"version":1,"name":"double-number","description":"Double a number","inputs":{"n":"number"},"steps":{"twice":{"transform":"$inputs.n * 2"}}}' > .taube/workflows/double-number.json
taube workflow list
taube workflow show double-number --json
taube workflow validate double-number --input n=21
taube workflow run return-answer --caller-harness shell --caller-session-id workflow-demo
taube workflow run double-number --input n=21 --caller-harness shell --caller-session-id workflow-demo
```

Use lowercase ASCII words separated by single hyphens for new workflow names (`[a-z]+(-[a-z]+)*`). Legacy short names matching `[A-Za-z_][A-Za-z0-9_]*` still work. Taube matches names exactly, including case, so `double-number` and `double_number` can coexist. Step IDs and expression identifiers follow their own rules.

Taube searches the invocation repository’s `.taube/workflows/` first. Outside Git it uses the invocation directory’s `.taube/workflows/`. Only a missing entry falls through to the effective Taube home’s `workflows/`. Fix an invalid project file or supply the personal file’s path explicitly. A symlinked root sets the real directory boundary for its files.

A slash or a final `.json` selects a path relative to `--cwd` or an absolute path. Use `taube workflow run './flows/my-task.json'` for names outside the grammar. Changing `--cwd` changes the execution directory and leaves short-name lookup in place. A file’s optional string `name` must match its basename without the final `.json`. A dash reads stdin, where the name defaults to `<stdin>`. An omitted description is empty.

To rename a workflow, rename its file (for example, `double_number.json` to `double-number.json`), update its `name` field if present, and update commands, scripts, and other callers that use the old short name or path.

`taube workflow list` shows names and descriptions. `taube workflow status` lists runs. Both list and show for definitions accept `--output text` (default), `--output json` or `--json`. The JSON list preserves description whitespace in `workflows` and reports invalid winners in `invalid`. Invalid definitions produce diagnostics and exit 2 while other rows remain visible. Explicit-path hints alone exit 0.

`taube workflow show NAME` also accepts a file or stdin. It shows the effective source, any shadowed file, settings and their consumers, and the fixed, defaulted, required or omitted fields of each step. Inspection needs no installed agent or supplied values. It leaves generated children unevaluated. Paths like `rounds#*.review` and `inspectDocs[*]` describe declarations only. Use concrete paths for stub replies.

## Configure roles

Metadata, settings and references require Taube 0.9.0 or later. They extend v1. Older strict readers reject these fields. For example, save this as `.taube/workflows/review.json` and use IDs advertised by your installed adapter.

```json
{
  "version": 1,
  "settings": {
    "review.agent": {"type": "agent", "default": "claude"},
    "review.model": {"type": "model", "required": true},
    "review.effort": {"type": "effort", "description": "Review depth", "default": "medium"}
  },
  "steps": {
    "review": {
      "agent": {"$setting": "review.agent"},
      "model": {"$setting": "review.model"},
      "effort": {"$setting": "review.effort"},
      "prompt": "Review README.md for broken links."
    }
  }
}
```

```sh
taube workflow show review
taube workflow validate review --set review.model=opus --set review.effort=high
taube workflow run review --set review.model=opus --set review.effort=high
```

Use a literal string to pin a field. Reference a setting of the same type to make it configurable. Each setting has exactly one string default or `"required": true` and may have a string description. Prefer `role.field` keys. Keys must be nonempty and contain neither whitespace nor `=`. Repeat bodies share the outer settings and several prompts can use the same key. Fresh and self-continuing prompts need an agent. The opening turn sets the conversation’s selections. Omit all three fields to inherit another prompt’s conversation.

Pass each `--set KEY=VALUE` once. The first equals sign separates the key and value. Other settings keep their defaults. Inputs and settings can share a key. Only `--input` supplies expression data. Generated prompts use literals and may select only effective outer targets. Generated workflows cannot declare inputs or settings.

Validation checks required settings, installed launchers and effective edit modes offline. Model or effort warnings indicate that ACP must confirm the selection before delivering the prompt. A worktree-relative launcher can receive an unverified mode warning until the actual run checkout exists. A live run or continuation resolves mode eligibility before the first new dispatch. An unsupported or unresolved mode returns `mode_unavailable`. Every generated child is restricted to the outer target allowlist. Preflight checks each allowed target for read-only access and any applicable granted mode, even when the generated definition ultimately selects a smaller set.

Continuation uses the saved definition and resolved settings, even if the file changes. It accepts no replacement overrides.

## Validate and run

Every `workflow run` registers a run under a [caller identity](cli.md#identify-the-calling-conversation), even for a transform or `--stub` with zero dispatches. In a plain shell, supply both flags as below. Omit them in a detected conversation. Run examples that omit the pair assume detection. Validation accepts neither caller flags nor `--detach`.

For live prompts use an installed target. Keep the same execution directory, inputs, settings and grant or worktree flags across commands.

```sh
taube workflow validate FILE --cwd DIR
taube workflow run FILE --cwd DIR --caller-harness shell --caller-session-id workflow-demo --stub REPLIES.json
taube workflow run FILE --cwd DIR --caller-harness shell --caller-session-id workflow-demo
```

Put the workflow argument first and `--stub` last for generated replies, or follow `--stub` directly with the reply filename relative to `--cwd`. For caller permissions, validate with `--permission-mode caller` and run with `--detach --permission-mode caller` under [active supervision](#supervise-detached-workflows).

A successful validation exits 0. Exit 2 covers both invalid definitions or inputs and usage errors such as `taube workflow validate FILE --detach`. Check `problems[].rule` for `usage`. Discovery failures and repeated single-value options exit 1.

Validation reports problems with path, rule and message, plus steps, targets, limits, dispatchBound and warnings. `limits.maxDispatches` caps the workflow dispatches Taube admits, including follow-ups, retries and schema corrections. `dispatchBound` estimates those same dispatches. Provider-internal tools and nested agents run outside this accounting. `readOnly` sets the adapter’s edit and permission modes; the provider may still delegate internally. If every model job must count toward a budget, explicitly prohibit provider-native delegation and independently verify provider activity. A prompt alone cannot enforce that limit. For each prompt, count (1 + retries), multiplied by (1 + schemaRetries) only for schema prompts, by each enclosing loop maximum and by the declared maxItems or effective maxSpread for a spread. Sum across steps including guarded branches. A bound above maxDispatches produces a warning. Dynamic cost is unknown.

| Limit | Default | Maximum |
| --- | ---: | ---: |
| maxDispatches | 50 | 200 |
| concurrency | 4 | 8 |
| maxSpread | 20 | 50 |
| maxRounds | 5 | 20 |
| retries | 1 | 3 |
| schemaRetries | 2 | 5 |
| stepTimeout (seconds) | 1800 | 7200 |
| runTimeout (seconds) | 7200 | 28800 |

Step timeout must be a positive integer at most stepTimeout. An expired dispatch fails that element; a run-wide limit stops admissions. Automatic retry needs a terminal result with promptDelivered false and code adapter_launch_failed, adapter_exited, transport_closed or queue_timeout. Unknown delivery, unclassified RPC errors and stop reasons do not qualify.

Use `workflow eval EXPRESSION --values FILE` for transform semantics with an object of bindings. A stub run executes control flow with zero dispatches and skips installed launcher and mode checks, including on continuation. It still checks workflow structure, settings and generated child targets. Use standalone validation for offline mode eligibility. A legacy reply map keys by step ID for all elements and rounds. For overrides use `{"$stubVersion":1,"byStep":{},"byPath":{"rounds#2.review":{"ready":true,"instruction":""}}}`. Exact paths win. Only $stubVersion selects the envelope; unknown IDs, paths and unsupported versions fail. Supply actual child definitions for dynamic steps: a default stub reply cannot invent a runnable graph.

Claude maps on/off to acceptEdits/default; Bash still requires permission in acceptEdits. Codex maps to workspace-write/read-only. Workspace-write permits sandboxed shell commands and workspace writes without an ACP request; read-only permits sandboxed read commands. A readOnly step enforces off, deny and empty allowances on each turn. Any ACP permission request from the adapter fails that dispatch with `permission_required`. An ordinary prompt failure fails the run. For a spread, the join applies its success threshold (`minOk`). For Claude file inspection, ask the child to use Glob, Grep and Read. Even a Bash command that only reads files can require permission and be denied. The default edits-off mode requires a trusted managed or registry-installed Claude or Codex launcher. Installed Grok Build, PATH-detected launchers and custom overrides lack a trusted edits-off mapping. Use a mapped launcher for read-only steps. When edits are authorized, `--accept-edits` requires live confirmation of the adapter’s edits-on mode. An explicit `readOnly` constraint takes precedence. A continuation uses the original conversation selectors and recorded launcher. The adapter must confirm the effective mode before prompt delivery, including a transition to stricter access.

For writing spreads choose `worktree:true` with run-level `--worktree`, or explicitly share via `worktree:"shared"`. Isolated elements start from the same run snapshot. Shared entries carry null worktree. Merge deliberately: in the run checkout inspect the successful element's recorded branch and commits, then use `git merge --no-ff BRANCH` for the chosen branch. Uncommitted element edits must be committed there first.

## Collect results

The foreground result contains runId, status, output, error, problems, totals, ordered steps and journal. Step summaries nest children; paths use one-based rounds, zero-based elements and / for dynamic children, for example rounds#1.review, inspectDocs[0] and plan/check. An interrupted run has status interrupted; a step that throws records failed and its diagnostic. Use `workflow status RUN --values` for values and `workflow journal RUN --tail N` for events. Without RUN, status returns a JSON array, newest first, scoped to the launching dispatcher (default limit 50). A verified dead engine appears interrupted. Invalid runs return null runId/output/journal. Exit codes are 0 completed, 1 failed, 2 invalid and 130 interrupted.

For background runs, [supervise the workflow](#supervise-detached-workflows) from registration through the final result.

Use `workflow stop RUN` to interrupt and `workflow continue RUN` to recover failed or interrupted runs within remaining budgets. Recovering a killed engine requires verified ownership and reconciled delivery; unknown ownership blocks takeover. Stop can clean up a dead engine’s identified children. Add `workflow stop RUN --epoch N` to bind the stop to the observed epoch (`epoch` of status, `journalEpoch` of a watch summary): a run that reached another epoch refuses with `{"stopping":false,"stale":true,"epoch":N}` and keeps the successor and its sessions untouched, while an accepted stop reports `{"stopping":true}` and an already terminal epoch `{"stopping":false}`. Calls without `--epoch` keep their earlier behavior. Completed runs are final.

Session records may carry `workflow:{runId,step}` for the executing step. Manual follow-ups retain the source binding. Use `workflow watch --once --mine` for the launching dispatcher’s snapshot and `workflow watch --id RUN` for detail. Workflow watch lines use version 1 independently of session contractVersion 1. List watch starts with `snapshot`. Detail starts with `tree` followed by a `run` summary, replays journal events in order, and follows live events and summary changes. Apply events beyond `throughSeq` to the tree. The final `run` summary immediately precedes `end`.

For a TypeScript consumer, import the workflow protocol separately from the session stream.

```ts
import { workflowStreamVersion, type WorkflowStreamLine } from "@losoft/taube/contract";
```

Check each line’s `version` against `workflowStreamVersion` before interpreting it as a `WorkflowStreamLine`. On reconnect, replace the tree with the new snapshot of nodes. Deduplicate journal entries by `event.runId` and `event.seq`. Events at or below the new tree’s `throughSeq` belong in the journal only. Apply each later event once to the tree.

Both watches use the same summary. Since 0.9.0 each new workflow summary carries `summaryVersion: 1`. The top-level fields `maxDispatches`, `runTimeout` (seconds) and `concurrency` report the effective saved launch budgets. The `cwd` field identifies the invocation directory. The `observedHarnesses` array lists distinct harness names from dispatch receipts in first-seen order across epochs. The `journalEpoch` field identifies the committed journal epoch. Historical data can omit any unknown value. A summary without the version marker still uses the base v1 format. Consumers should display those fields as unavailable, ignore unknown line types and fields, and reject unsupported major versions. Invocation and workflow file paths are visible within the existing run scope, selected by the launching dispatcher or by `--all`.

During continuation, the list retains each admitted run’s last coherent summary until its manifest matches the journal. Six consecutive failed observations produce a delayed warning. Recovery or confirmed removal closes that warning episode. Detail and one-shot list retry after 100, 200, 400, 800 and 1000 ms, then exit unsuccessfully if the observation still fails. Diagnostics use stderr and the prefix `taube.workflow.v1 ` followed by JSON. Reading stdout remains sufficient for workflow data. A scope change immediately revokes the row. Elapsed time is sampled on emitted summaries and by itself does not trigger a new record. Journal records without a public payload mapping appear as `opaque` events with the journal envelope and source type.

Watch emits allowlisted metadata. The private journal can contain rendered prompts, replies and step values (0700 run directory, 0600 files). Scoped session turns expose conversations. [Preview pruning](parallel-jobs.md#prune-sessions-and-workflows) before removing journals or worktrees.

## Executable examples

- [Review and fix](examples/review-fix.json) keeps the reviewer conversation across rounds. Validate and run with --accept-edits for authorized repairs. To exercise repair followed by approval, stub review by step with ready false and an instruction, then override rounds#2.review as above.
- [Implement, verify and repair](examples/review-ownership.json) keeps the implementer's conversation and sends it the findings from a fresh verifier. Validate and run with `--accept-edits` for authorized changes.
- [Fan-out with verification](examples/verify-sections.json) checks README headings in independent conversations and joins verdicts to their original sections. Run with --stub for a local control-flow check.
- [Bounded discussion](examples/bounded-discussion.json) compares independent assessments and returns the mediator’s open points to both participants in a second round when needed. Use Taube 0.9.0+ and supply a decision with `--input topic=VALUE`. Check the final recommendation, open points and whether the repeat reached its stopping condition.
- [Pinned review](examples/pinned-review.json) reviews an exact implementation commit and checks its citations in a continued turn. Its canonical repository path is `plugins/taube/skills/taube-docs/references/examples/pinned-review.json`.

### Pinned review

After implementation produces a local commit, the orchestrator verifies the project checks against that full commit and records the repository, full revision, commands and outcomes in `checks`. Prepare a clean, isolated checkout of that revision, confirm its HEAD and use it as the entire run's `--cwd`. Pass the example's absolute filename. Workflow steps share the execution directory, and spread isolation starts from the run snapshot. If checkout inspection is unavailable, supply only the excerpts needed for the review, with repository, full revision, relative path and original line numbers. Keep the complete rendered prompt, including the schema instruction, within 256 KiB. Omit unnecessary sensitive material because the private journal can retain prompts, replies and values.

The example's `review.adapter` setting defaults to Claude. Select Codex with `--set review.adapter=codex`. For a live run use an authenticated canonical launcher recorded from `registry-install` or `managed`, with live mode confirmation available. Offline validation rejects identifiable unmapped read-only targets with `readonly-mode-unavailable`. Claude runs in `default` mode and uses native Read, Glob and Grep throughout the conversation. Bash, shell and Git commands can trigger an ACP permission request even when they only read files. Codex runs in `read-only` mode and can use sandboxed read commands. Both can read supplied excerpts directly. Treat source as data and prohibit nested agents in the prompt. Verify provider-internal activity separately where observable and record any gaps in that evidence.

Put inspection constraints in the prompt before Taube appends the schema instruction. Every loop round renders the prompt again. Repeat the constraints on any author-controlled follow-up. Taube generates schema corrections beginning with “Correct your final JSON value.” and authors cannot customize that text. The original constraints apply throughout the conversation. Taube rebuilds permission settings for every turn, including corrections and retries. All workflow dispatches use `--installed-only` and `--no-allow`, so workflow allowances cannot preauthorize Bash. An ACP permission request in the read-only reviewer fails with `permission_required`, ends the ordinary run and is non-retryable. Report precisely which evidence is missing, mark unsupported claims unverified and avoid repeating a denied request or widening permissions.

1. Validate with the intended execution directory, inputs, settings and grants. Supply `repository`, `revision` and `task`, plus `checks` or `excerpts` as applicable.
2. Stub both rounds with the same inputs and grants. For example, give `rounds#1.review` a result of `{"status":"missing-evidence","findings":[],"citations":[],"missingEvidence":["Original line numbers for README.md"]}` and `rounds#2.review` an approved result with a citation. Check that the run completes two rounds and returns the second result in the loop's final values. A stub performs zero dispatches. A receipt and a successful stub establish no adapter permission behavior.
3. Run a small real Claude checkout review. Verify a repository, revision, path and line citation against the pinned source, confirm a continued round and a successful terminal workflow result, and exercise a case with missing evidence. Use a controlled adapter response to test schema correction separately from model compliance. Confirm deny, no edits and no allowances on every turn, and separately confirm the terminal permission failure.
4. Report implementation and review outcomes independently. If review stops before a verdict, record the implementation commit and its check evidence, report the missing verdict and the failure or missing evidence, and keep the required review outstanding.

## Supervise detached workflows

Start a validated workflow with `taube workflow run FILE --detach`. Add `--permission-mode caller` only if you can supervise requests. Caller mode requires detach. Save the registration receipt’s `runId` as `RUN`. Keep the same Taube home, caller host and conversation. For workflow requests, use the implicit launching dispatcher or pass `--dispatcher "$RUN"`.

If you supplied a caller pair, repeat it on `workflow permissions`, `workflow questions`, `workflow decision` (both wait and acknowledgement) and caller-mode `workflow continue`. For example, use `taube workflow questions "$RUN" --wait --caller-harness shell --caller-session-id workflow-demo`. Leave both flags off `workflow wait`.

Start the applicable waits **concurrently**. Keep the caller active so it can respond as each command returns.

| Wait | What to do |
| --- | --- |
| `taube workflow wait "$RUN"` | Check the current epoch’s terminal status, output and artifacts. A read-only waiter verifies the published result against the journal. On `observation_failed` (exit 1), retry the wait with write access to the workflow store. The outcome is still unverified. |
| `taube workflow permissions "$RUN" --wait --include-action` | In caller mode, match the step, session, request and expiry. For shell requests require `inspection: "complete"` and verify `action.command` and `action.cwd`. Previews can omit details. Cancel incomplete actions and request a shorter command with an explicit directory if it exceeds 2 KiB. |
| `taube workflow questions "$RUN" --wait` | For steps with [caller questions](permissions.md#answer-a-caller-question), use the returned `sessionId` and `question.id`. Check the step’s capabilities first. The native Codex profile excludes workflow steps. |
| `taube workflow decision "$RUN" --wait` | For workflows that can end with a decision, [collect the choice](#collect-a-terminal-decision) even if the engine completed successfully. |

Choose the response that matches the event. Approve only an offered option for an authorized action. The run ID is the step session’s dispatcher.

```sh
taube sessions permission "$ID" "$REQUEST_ID" --option "$OPTION_ID" --dispatcher "$RUN"
taube sessions permission "$ID" "$REQUEST_ID" --cancel --dispatcher "$RUN"
taube sessions answer "$ID" --question-id "$QID" --text "Keep the parser" --dispatcher "$RUN"
```

Repeat each live permission or question wait after answering or after an empty 15-second timeout while the run is active. Reconnecting can return the same pending request. On `permission_channel_unavailable` (exit 1), retry on the runner host with the same Taube home and loopback access before expiry. At completion close the live waits and collect any outstanding decision.

### Collect a terminal decision

Have the workflow’s `output` expression produce an object like this one. Use the exact path of a step that ran, such as `review` or `rounds#2.review`, and a nonempty question.

```json
{"status":"needs_decision","decision":{"step":"review","question":"Which change should we retain?"}}
```

The initiating caller can repeat the decision wait after disconnecting. It returns the same `decision.id` until acknowledged, or `decision: null` when none is pending. Show the run ID, step and question to the user. Save the answer for the next run’s input, then run `taube workflow decision "$RUN" --ack "$DECISION_ID"`. Only the first acknowledgement returns `acknowledged: true`. It records receipt only. Start a new run to use the answer. The original result remains available through `workflow wait`.
