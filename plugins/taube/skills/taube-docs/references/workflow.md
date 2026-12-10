# Workflow reference

Write a JSON object with `version: 1`, ordered `steps`, and optional `inputs`, `limits`, `define` and `output`. Steps run in declaration order. Use unique identifier keys throughout the file. Duplicate keys, built-in function names, reserved variables and dangerous object keys are rejected.

| Step | Fields and result |
| --- | --- |
| Prompt | `agent`, `prompt` and optional `model`, `effort`, `timeout`, `continue`, `schema`, `readOnly`. Returns text or schema-checked JSON. |
| Transform | `transform` evaluates one expression and returns its JSON value. |
| Loop | `repeat: {max, until?, state?}` with sibling `steps`. Returns `{count,done,last}` plus `state` when defined. |
| Dynamic workflow | `workflow` evaluates to `{steps,output?}`. Returns the output or its top-level step values. |

Choose exactly one step kind. Any step may have a `when` expression. A false or empty guard skips the step and leaves its value absent.

## Expressions and replies

Declare an input as `"topic":"string"` or `"topic":{"type":"string","default":"links"}` inside `inputs`. Pass each supplied input once with `--input NAME=VALUE`. Numbers need finite JSON numbers, booleans take literal true or false, and json takes JSON text, for example `--input 'sections=["Usage"]'`. Run requires all inputs without defaults.

JSONata expressions read earlier values as `$stepId` and inputs as `$inputs.topic`. Bare field names refer to the current element within a path or predicate. Write `[$review.findings[severity="high"]]` to preserve an array across zero, one or many matches. An empty sequence is valid within expressions but fails at a placeholder, transform, state or output boundary. JSON null is a value. A prompt interpolates `${expression}`; write `$${` for a literal opener. Arrays of source lines join with newlines. Use a transform for complex placeholder syntax. Defines are function literals using parameters, locals, allowed built-ins and earlier defines. Evaluation is deterministic. Use `$json(value)` to render JSON and `$chunk(array,size)` with a positive integer size.

A reply schema has an object or array root. Supported keywords are `type enum const properties required additionalProperties items minItems maxItems minLength maxLength minimum maximum description`. Only the final top-level JSON answer counts. A failed schema check requests a correction in the same native conversation, charged against dispatch and schema-retry budgets. The current default is two corrections.

## Parallel elements, rounds and conversations

Put `spread` on a prompt. The guard runs once before the spread. An empty sequence gives zero elements, a singleton gives one. A spread depending on a skipped value reports that dependency. Each prompt sees `$item` and zero-based `$index`. The join returns input-ordered `ok` entries with index, item, value, worktree and `errors` entries with index, item, error, worktree. Match records by item or stable ID. Default success requires all elements. Positive `minOk` fails an empty spread. Optional integer `maxItems` caps actual width before dispatch and narrows the static bound. Zero allows only empty input. A declaration above effective `limits.maxSpread` fails validation.

A repeat executes its body before testing `until`. Round numbering starts at one. Use `state: {"init":"{'seen': []}","next":"{'seen': $append($state.seen, $answer.id)}"}` inside `repeat`. Each round and its `next` read the old object. Keep every initial key. The guard `until` sees the updated object. At exhaustion `done` is false unless the final guard succeeded. Outer steps read final body values through `$loop.last`. An inner loop without its own initializer inherits the enclosing state and returns it in its loop value.

An ordinary prompt opens a fresh conversation. Inside a local loop, set both `continue` to the step's own ID and `agent` to open once and follow up on later rounds. To continue another earlier non-spread prompt, omit agent/model/effort. A skipped source without a conversation cannot be continued. Spreads cannot continue or be continued. Dynamic invocations start fresh conversations, inherit outer values and defines, share run counters and can use only declared outer targets. Continue cannot cross that boundary. Dynamic grants intersect at every level. The default is read-only and an inner false cannot widen an ancestor's grant.

## Validate and run

Use an installed target. A safe bare NAME selects only the invocation project's `.taube/workflows/NAME.json`. A slash or .json suffix selects a path, and - reads stdin. Use identical execution cwd, inputs and grant/worktree flags throughout:

```sh
taube workflow validate FILE --cwd DIR
taube workflow run FILE --cwd DIR --stub REPLIES.json
taube workflow run FILE --cwd DIR
```

Validation reports problems with path, rule and message, plus steps, targets, limits, dispatchBound and warnings. Use limits.maxDispatches to cap admitted openings, retries and corrections. The bound includes loop maxima and spread width, including skipped branches. Dynamic cost is unknown. Use `workflow eval EXPRESSION --values FILE` for transform semantics with an object of bindings. A stub run executes control flow with zero dispatches. A legacy reply map keys by step ID for all elements and rounds. For overrides use `{"$stubVersion":1,"byStep":{},"byPath":{"rounds#2.review":{"ready":true,"instruction":""}}}`. Exact paths win. Only $stubVersion selects the envelope; unknown IDs, paths and unsupported versions fail. Supply actual child definitions for dynamic steps: a default stub reply cannot invent a runnable graph.

Claude maps on/off to acceptEdits/default; Bash still requires permission in acceptEdits. Codex maps to workspace-write/read-only. Workspace-write permits sandboxed shell commands and workspace writes without an ACP request; read-only permits sandboxed read commands. A readOnly step enforces off, deny and empty allowances on each turn. Mapping requires a canonical recorded claude-acp or codex-acp launcher from registry-install or managed. Resume uses that conversation's recorded launcher provenance. For PATH/custom or unknown launchers off is refused; on requires advertised literal acceptEdits and strict confirmation. Offline validate rejects identifiable unmapped readOnly targets. Run rechecks the effective worktree cwd and current configuration before dispatch and requires live mode confirmation.

For writing spreads choose `worktree:true` with run-level `--worktree`, or explicitly share via `worktree:"shared"`. Isolated elements start from the same run snapshot. Shared entries carry null worktree. Merge deliberately: in the run checkout inspect the successful element's recorded branch and commits, then use `git merge --no-ff BRANCH` for the chosen branch. Uncommitted element edits must be committed there first.

## Collect results

The foreground result contains runId, status, output, error, problems, totals, ordered steps and journal. Step summaries nest children; paths use one-based rounds, zero-based elements and / for dynamic children. Use `workflow status RUN --values` for values and `workflow journal RUN --tail N` for events. Invalid runs return null runId/output/journal. Exit codes are 0 completed, 1 failed, 2 invalid and 130 interrupted.

`workflow run FILE --detach` acknowledges durable registration with runId, running status and journal. `workflow wait RUN` returns the current epoch's foreground result. Caller permissions require detach. List with `workflow permissions RUN --wait`, then use `sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel` as the original caller under the run dispatcher. Use `workflow stop RUN` to interrupt and `workflow continue RUN` to recover a failed run within its remaining budgets.

Session records may carry `workflow:{runId,step}` for the executing step. Manual follow-ups retain the source binding. Use `workflow watch --once --mine` for the launching dispatcher’s snapshot and `workflow watch --id RUN` for detail. Workflow watch lines use version 1 independently of session contractVersion 1. List watch starts with snapshot; detail watch starts with tree. Apply events beyond throughSeq to the tree. Ignore unknown line types and fields; reject unsupported major versions. Watch omits raw prompts, replies and values.

## Executable examples

- [Review and fix](examples/review-fix.json) keeps the reviewer conversation across rounds. Validate and run with --accept-edits for authorized repairs. To exercise repair followed by approval, stub review by step with ready false and an instruction, then override rounds#2.review as above.
- [Fan-out with verification](examples/verify-sections.json) checks README headings in independent conversations and joins verdicts to their original sections. Run with --stub for a local control-flow check.
