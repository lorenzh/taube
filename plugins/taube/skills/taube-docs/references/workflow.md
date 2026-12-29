# Workflow reference

A workflow is a JSON file that sends prompts to agents in a fixed order. Use it when a job has several steps, for example a review, a repair and a second review. Each step can read the results of the steps before it.

This workflow asks Claude for a list of findings and then counts them.

```json
{
  "version": 1,
  "inputs": {"file": {"type": "string", "default": "README.md"}},
  "steps": {
    "review": {
      "agent": "claude",
      "prompt": "Review ${$inputs.file} for broken links.",
      "schema": {
        "type": "object",
        "required": ["findings"],
        "properties": {"findings": {"type": "array", "items": {"type": "string"}}}
      }
    },
    "total": {"transform": "$count($review.findings)"}
  }
}
```

Save it as `review-links.json` and try it without calling an agent. `--stub` replaces every reply with a value that fits the schema.

```sh
taube workflow run ./review-links.json --stub
```

In a plain shell, also [supply a caller](#validate-and-run). To run it for real, see [Validate and run](#validate-and-run). To give a workflow a name, see [Discover definitions](#discover-definitions). More complete files are under [Executable examples](#executable-examples).

## Steps

The file needs `version: 1` and a `steps` object keyed by step ID. `name`, `description`, `settings`, `inputs`, `limits`, `define` and `output` are optional. Steps run in the order their keys appear in the file.

Each step is exactly one of these four kinds.

| Step | Fields and result |
| --- | --- |
| Prompt | `prompt`, `agent` for opening a conversation, and optional `model`, `effort`, `timeout`, `continue`, `followUpPrompt`, `schema`, `readOnly`. Returns text or schema-checked JSON. |
| Transform | `transform` evaluates one expression and returns its JSON value. |
| Loop | `repeat: {max, until?, state?}` with sibling `steps`. Returns `{count,done,last}` plus `state` when defined. |
| Dynamic workflow | `workflow` evaluates to `{steps,output?}`. Returns the output or its top-level step values. |

A prompt step can also run once per element of a list. See [Run one prompt for many elements](#run-one-prompt-for-many-elements).

**Conditions.** Any step may have a `when` expression. If it is false or empty, Taube skips the step and its value is absent. Guards use JSONata truthiness: `"false"` is a nonempty string and therefore true. Zero, `""`, `[]`, `{}`, null and an empty sequence are false. An array is true if any member is truthy.

**Result.** Without an `output` expression, the result contains the values of the top-level steps that ran. Skipped steps are omitted.

**Step IDs.** They match `[A-Za-z_][A-Za-z0-9_]*` and are unique throughout the file. These names are reserved: inputs, item, index, round, state, `__proto__`, prototype, constructor, function names (including json and chunk) and all define names. Taube also rejects duplicate keys and dangerous object keys.

A file can have up to 200 step definitions and three nested loops.

## Expressions and replies

### Pass inputs

Declare an input inside `inputs` as `"topic":"string"` or as `"topic":{"type":"string","default":"links"}`. Pass each one once with `--input NAME=VALUE`.

| Type | Value on the command line |
| --- | --- |
| `string` | Any text |
| `number` | A finite JSON number |
| `boolean` | `true` or `false` |
| `json` | JSON text, for example `--input 'sections=["Usage"]'` |

`workflow validate` checks declarations, defaults and the inputs you supply. `workflow run` also requires every input without a default.

### Read values

Expressions use [JSONata](https://jsonata.org/). `$stepId` reads an earlier step and `$inputs.topic` reads an input. A bare field name refers to the current element within a path or predicate.

- In a prompt, `${expression}` inserts a value. Write `$${` for a literal opener. For a dollar directly before a price, use `${'$' & $inputs.price}`, because a second dollar before the opener escapes it.
- `[$review.findings[severity="high"]]` keeps an array, whether it matches zero, one or many elements.
- An empty sequence is valid within an expression. It fails where a value leaves the expression: at a placeholder, transform, state or output. JSON null is a value.
- `$json(value)` renders JSON. `$chunk(array,size)` splits an array and needs a positive integer size.
- You can write a prompt as an array of source lines. Taube joins them with newlines.
- If a placeholder gets complicated, move it into a transform.

Entries of `define` are function literals. They can use parameters, locals, allowed built-ins and earlier defines, but not themselves, steps or workflow inputs. Evaluation is deterministic.

### Ask for JSON

With a `schema`, Taube checks that the reply is JSON of the right shape. The root has a single type, object or array. Type lists are allowed only below the root. Supported keywords are `type enum const properties required additionalProperties items minItems maxItems minLength maxLength minimum maximum description`.

Only the final top-level JSON answer counts. If it doesn't fit, Taube asks for a correction in the same conversation. Each correction counts against the dispatch and schema-retry budgets. The default of two corrections permits up to three schema prompts for one execution, within the run budget.

## Parallel elements, rounds and conversations

### Run one prompt for many elements

Put `spread` on a prompt step to send the prompt once per element of a list. The elements run in parallel, up to the `concurrency` limit. Each prompt sees `$item` and the zero-based `$index`.

- **Result.** The step returns two lists in input order: `ok` with index, item, value and worktree, and `errors` with index, item, error and worktree. Match records by item or by a stable ID.
- **Success.** By default every element must succeed. `minOk` lowers that number. A positive `minOk` fails an empty spread.
- **Width.** `maxItems` is an optional integer that caps the number of elements. The run fails before dispatch if the list is longer. It also narrows the dispatch bound that validation computes. Zero allows only an empty list. A value above the effective `limits.maxSpread` fails validation.
- **Empty and single values.** An empty sequence gives zero elements, a single value gives one.
- **Conditions.** `when` runs once, before the spread. If the spread depends on a skipped value, the error names that dependency.

### Repeat steps

A `repeat` runs its `steps`, then tests `until`. It stops when `until` is true or after `max` rounds. `max` can't exceed `limits.maxRounds`.

`$round` is the current round, starting at one. You can read it in the loop body (including prompt placeholders), in `state.next` and in `until`. For example, `${$inputs.pages[$round - 1]}` inserts one page per round.

Steps after the loop read the values of the final round through `$loop.last`, where `loop` is the ID of the loop step. If the rounds run out, `done` is false unless the final `until` succeeded.

A step can't read itself, a later step or a value from a previous round. To carry something over, add `state` inside `repeat`:

```json
{"max": 3, "state": {"init": "{'seen': []}", "next": "{'seen': $append($state.seen, $answer.id)}"}}
```

- A state needs both `init` and `next`, and each returns an object.
- The steps of a round and its `next` read the old object. `until` sees the updated one.
- `next` may add keys but has to keep every initial key.
- Use `$exists` on an earlier step that its guard may have skipped.
- An inner loop without its own initializer inherits the enclosing state and returns it in its loop value.

## Conversation ownership

Decide for each prompt step whether the agent should remember earlier turns. Two steps with the same role or agent can still have separate conversations.

| Policy | v1 step fragment |
| --- | --- |
| Fresh on every execution | `{"agent":"claude","prompt":"Review the current change independently."}` |
| Continue its own conversation | `{"agent":"claude","continue":"implement","prompt":"Implement the current requirements."}` |
| Continue an earlier step | `{"continue":"implement","prompt":"Address the verifier's findings."}` |

- **Fresh and self-continuing** steps require `agent` and may set `model` and `effort`. Eligible outer prompts can use [typed settings](#configure-roles).
- **A self-continuing step**, `implement` in the second row, only works inside a repeat. Its first execution opens the conversation. Later ones keep its selections.
- **A step that continues an earlier one** must omit `agent`, `model` and `effort`. To switch agents, open a fresh conversation and pass the needed context in the prompt.

Name an owner that will have run before the follow-up. After a loop, a follow-up can name a prompt inside it and gets its latest conversation. A skipped owner with no previous conversation is unavailable. Spreads always open fresh conversations, so you can't continue one. If the history is lost on a later turn, treat it as a failed continuity check.

### Pass findings on

A conversation doesn't know what other steps found. Put it in the prompt, for example `${$verify}` in a follow-up to the implementer.

- For a blind review, give the reviewer only the material it needs.
- For a recheck, continue the earlier reviewer and pass the changes to check.
- In a debate, let each reviewer and the mediator continue their own conversation. Pass the relevant outputs explicitly.

### Send a shorter follow-up

A step inside a loop often needs the complete brief once and only the news afterwards. With Taube 0.9.0+, add a string `followUpPrompt` to a prompt step with a reachable `continue`. Older validators reject the field.

- `prompt` holds the complete brief, including any current state the author supplies.
- `followUpPrompt` holds the new information and the action, for example `"Address the verifier's findings: ${$verify.instruction}"`.

Taube picks one after the conversation is established, the launcher and permissions are confirmed and the applicable selections are checked. A new conversation gets `prompt`. A confirmed inherited conversation can use `followUpPrompt`, even in round one. A step with only `prompt` sends it every time.

Taube validates every reply. In a focused turn it can leave out schema text that the conversation already has. It sends the text again if the schema changed or the earlier delivery is uncertain. Schema corrections take precedence over both prompts. A lost continuation fails. During `workflow continue`, Taube first reconciles pending deliveries. If a delivery stays ambiguous, it doesn't send that prompt again.

To check continuity, capture the outgoing ACP messages and conversation IDs over at least two iterations. Resumed turns share an ACP conversation ID, fresh turns get distinct ones and separate debate roles keep separate ones. A follow-up can get a new Taube session-record ID. Stub runs check only the control flow.

### Limits of a dynamic workflow

A `workflow` step runs steps that an earlier step produced. These rules keep it within what the file allows:

- **Agents.** Its prompts can open conversations only with targets that the prompts of the outer file declare. Without such prompts, generated prompts can't dispatch.
- **Values.** It inherits outer values and defines and shares the run counters. Child IDs must avoid outer names in scope and all defines.
- **Conversations.** Each invocation has its own scope. `continue` can't cross that boundary.
- **Depth.** A dynamic child can start one further child. A third level fails with `limit_reached`.
- **Edits.** The default is read-only. The grants of all levels are combined, and the strictest wins. An inner `readOnly: false` can't widen what an ancestor allows.

A stricter read-only follow-up needs the recorded adapter to confirm the restriction before Taube delivers the prompt.

## Discover definitions

Give a workflow a name to run it without a path. A file in `.taube/workflows/` of your repository travels with the project in Git. A file in `workflows/` of the Taube home is personal.

These commands create one of each and run both. Use a repository root and a plain shell, and choose unused names. Replace `workflow-demo` with a stable ID for this shell session. Check `taube surfaces --caller` first: if Taube detects your conversation, omit both caller flags to avoid `caller_conflict`.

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

### Names and files

Use lowercase ASCII words separated by single hyphens for new names (`[a-z]+(-[a-z]+)*`). Legacy short names matching `[A-Za-z_][A-Za-z0-9_]*` still work. Names are matched exactly, including case, so `double-number` and `double_number` can coexist. Step IDs and expression identifiers follow their own rules.

Taube looks for a name in this order:

1. `.taube/workflows/` of the repository you run the command in. Outside Git, of the current directory.
2. `workflows/` of the effective Taube home, only if the first has no such entry.

So an invalid project file doesn't fall back to your personal one. Fix it or pass the path of the personal file. If a root is a symlink, its target sets the directory boundary for the files.

To use a file directly, pass a path: anything with a slash or a final `.json`, relative to `--cwd` or absolute. For names outside the grammar, write `taube workflow run './flows/my-task.json'`. `--cwd` changes the execution directory, not the lookup of short names. A dash reads stdin, where the name defaults to `<stdin>`.

The optional string `name` in a file must match its filename without the final `.json`. A missing description is empty. To rename a workflow, rename the file (for example, `double_number.json` to `double-number.json`), update its `name` field if present, and update every command, script or other caller that uses the old name or path.

### List and show

`taube workflow list` shows names and descriptions of the definitions. `taube workflow status` lists runs.

`taube workflow show NAME` also accepts a file or stdin. It shows the source in effect, any shadowed file, the settings with their consumers, and which fields of each step are fixed, defaulted, required or omitted. It needs no installed agent and no supplied values. It doesn't evaluate generated children. Paths like `rounds#*.review` and `inspectDocs[*]` describe declarations only. Use concrete paths for stub replies.

Both `list` and `show` accept `--output text` (default), `--output json` or `--json`. The JSON list keeps the whitespace of descriptions in `workflows` and reports invalid definitions that win their name in `invalid`. An invalid definition prints a diagnostic and exits 2, and the other rows stay visible. Hints to use an explicit path alone exit 0.

## Configure roles

A setting lets you change the agent, model or effort of a step without editing the file. Settings, their references and the `name` and `description` metadata require Taube 0.9.0 or later. They extend v1. Older strict readers reject these fields.

Save this as `.taube/workflows/review.json`. Use IDs that your installed adapter advertises.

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

Write a literal string to pin a field. Write a `$setting` reference of the same type to make it configurable.

- A setting has exactly one string `default` or `"required": true`. It may have a string description.
- Prefer keys like `role.field`. A key can't be empty and can't contain whitespace or `=`.
- Several prompts can use the same key. Repeat bodies share the outer settings.
- The opening turn sets the selections of a conversation. A step that continues another prompt's conversation omits all three fields.

Pass each `--set KEY=VALUE` once. The first equals sign separates key and value. Other settings keep their defaults. An input and a setting can share a key, but only `--input` supplies data to expressions. Generated workflows can't declare inputs or settings. Their prompts use literals and may select only the effective outer targets.

**What validation can tell you.** It checks required settings, installed launchers and effective edit modes offline. A warning about a model or effort means that ACP has to confirm the selection before Taube delivers the prompt. A launcher relative to the worktree can get an unverified mode warning until the run checkout exists.

**What a run checks.** A live run or continuation settles whether each mode is supported before the first new dispatch. An unsupported or unresolved mode returns `mode_unavailable`. For generated workflows, this check covers every allowed target for read-only access and any granted mode, even if the generated definition ends up using fewer.

A continuation uses the saved definition and settings, even if the file changed since. It accepts no overrides.

## Validate and run

Validate first, then try the control flow with `--stub`, then run it. Keep the same execution directory, inputs, settings and grant or worktree flags across the three commands.

```sh
taube workflow validate FILE --cwd DIR
taube workflow run FILE --cwd DIR --caller-harness shell --caller-session-id workflow-demo --stub REPLIES.json
taube workflow run FILE --cwd DIR --caller-harness shell --caller-session-id workflow-demo
```

Every `workflow run` needs a [caller identity](cli.md#identify-the-calling-conversation), even with `--stub` or with transforms only. In a plain shell, supply both flags as above. Omit them in a detected conversation. The other run examples on this page assume detection. `workflow validate` accepts neither the caller flags nor `--detach`.

Live prompts need an installed target.

For caller permissions, validate with `--permission-mode caller` and run with `--detach --permission-mode caller` under [active supervision](#supervise-detached-workflows).

### Read the validation report

The report lists problems with path, rule and message, plus steps, targets, limits, dispatchBound and warnings.

| Exit code | Meaning |
| --- | --- |
| 0 | The workflow is valid. |
| 1 | Workflow discovery failed, or a single-value option appears twice. |
| 2 | The definition or an input is invalid, or the command was wrong, such as `taube workflow validate FILE --detach`. A wrong command has `usage` in `problems[].rule`. |

`dispatchBound` is the worst case for this file. For each prompt, count (1 + retries). For a schema prompt, multiply by (1 + schemaRetries). Multiply by the maximum of each enclosing loop, and for a spread by the declared maxItems or the effective maxSpread. Then add up all steps, including guarded branches. A bound above maxDispatches gives a warning. The cost of a dynamic workflow is unknown.

`limits.maxDispatches` caps what Taube admits, including follow-ups, retries and schema corrections. It can't see tools and nested agents inside a provider. `readOnly` sets the edit and permission modes of the adapter, and the provider may still delegate internally. If every model job must count toward a budget, prohibit such delegation explicitly and verify the provider activity independently. A prompt alone can't enforce that limit.

### Limits and retries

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

Set your own values under `limits`. The `timeout` of a step is a positive integer of seconds, at most stepTimeout. If a dispatch runs out of time, that element fails. A limit of the whole run stops further dispatches.

Taube retries by itself only if the prompt surely never arrived: a terminal result with promptDelivered false and the code adapter_launch_failed, adapter_exited, transport_closed or queue_timeout. Unknown delivery, unclassified RPC errors and stop reasons don't qualify.

### Test without an agent

A `--stub` run goes through the control flow with zero dispatches. It checks the structure, the settings and the targets of generated children. It skips the checks for installed launchers and modes, also on continuation. Use `taube workflow validate` for those.

Without a file, stubs use a value that fits the schema or fixed text. Put the workflow argument first and `--stub` last in that case. To supply replies, put the filename directly after `--stub`, relative to `--cwd`. A simple reply file maps a step ID to one value for all elements and rounds. To give single executions their own reply, use this form:

```json
{"$stubVersion":1,"byStep":{},"byPath":{"rounds#2.review":{"ready":true,"instruction":""}}}
```

Exact paths win. Only $stubVersion selects this form. Unknown IDs, paths and unsupported versions fail. A dynamic step needs actual child definitions, because a default reply can't invent a runnable graph.

To try a single expression, use `taube workflow eval EXPRESSION --values FILE`. It follows the rules of a transform. The file holds an object of bindings.

### Let steps edit files

By default, steps can't edit. Pass `--accept-edits` to allow it. A step with `readOnly` stays read-only anyway.

| Adapter | Edits on | Edits off |
| --- | --- | --- |
| Claude | `acceptEdits`. Bash still requires permission. | `default` |
| Codex | `workspace-write`. Permits sandboxed shell commands and workspace writes without an ACP request. | `read-only`. Permits sandboxed read commands. |

- **Edits off** needs a trusted mapping. Only a managed or registry-installed Claude or Codex launcher has one. Installed Grok Build, launchers detected on PATH and custom overrides don't. Use a mapped launcher for read-only steps.
- **Edits on** needs the adapter to confirm the mode live.
- **`readOnly` steps** enforce edits off, deny and empty allowances on every turn. Any ACP permission request from the adapter fails that dispatch with `permission_required`.
- **Continuations** use the original conversation selections and the recorded launcher. The adapter must confirm the effective mode before Taube delivers the prompt, also when access gets stricter.

If an ordinary prompt fails, the run fails. A spread applies its success threshold (`minOk`).

To let Claude inspect files in a read-only step, ask it to use Glob, Grep and Read. Even a Bash command that only reads files can need permission, and then it is denied.

### Keep parallel writers apart

If a spread writes, choose one of two options:

- `worktree:true` with `--worktree` on the run. Each element gets its own branch, and all start from the same snapshot of the run.
- `worktree:"shared"`. The elements write in the same directory. Their entries have a null worktree.

Taube doesn't merge the branches. In the run checkout, inspect the recorded branch and commits of each successful element. Commit any uncommitted edits there first, then use `git merge --no-ff BRANCH` for the branch you chose.

## Collect results

A foreground run prints one JSON result with runId, status, output, error, problems, totals, ordered steps and journal. For background runs, [supervise the workflow](#supervise-detached-workflows) from registration to the final result.

| Exit code | Meaning |
| --- | --- |
| 0 | completed |
| 1 | failed |
| 2 | invalid. runId, output and journal are null. |
| 130 | interrupted |

Children are nested below their step. Paths use one-based rounds, zero-based elements and `/` for dynamic children, for example `rounds#1.review`, `inspectDocs[0]` and `plan/check`. A step that throws records failed and its diagnostic.

| You want | Command |
| --- | --- |
| The step values of a run | `taube workflow status RUN --values` |
| The last events | `taube workflow journal RUN --tail N` |
| Your recent runs | `taube workflow status`. Prints a JSON array, newest first, for the launching dispatcher. The default limit is 50. A run whose engine is verifiably dead appears interrupted. |
| Stop a run | `taube workflow stop RUN`. It can also clean up the identified children of a dead engine. |
| Recover a failed or interrupted run | `taube workflow continue RUN`, within the remaining budgets. Completed runs are final. |

To recover a run whose engine was killed, Taube must verify the ownership and reconcile what was delivered. Unknown ownership blocks the takeover.

### Stop only the epoch you saw

A continued run starts a new epoch. If someone continues a run while you decide to stop it, `--epoch N` protects the newer epoch. Take N from `epoch` of the status or `journalEpoch` of a watch summary.

| Result of `taube workflow stop RUN --epoch N` | Meaning |
| --- | --- |
| `{"stopping":true}` | Taube accepted the stop. |
| `{"stopping":false}` | That epoch had already ended. |
| `{"stopping":false,"stale":true,"epoch":N}` | The run reached another epoch. It and its sessions stay untouched. |

Calls without `--epoch` keep their earlier behavior.

### Watch runs

Use `taube workflow watch --once --mine` for a snapshot of the launching dispatcher and `taube workflow watch --id RUN` for one run. Watch prints metadata only. The private journal can contain rendered prompts, replies and step values (0700 run directory, 0600 files). To read conversations, use the scoped session turns.

[Preview pruning](parallel-jobs.md#prune-sessions-and-workflows) before you remove journals or worktrees.

### Read the watch stream from a program

Workflow watch lines use version 1, independently of the `contractVersion` 1 of the session stream. The list watch starts with `snapshot`. The detail watch starts with `tree` and a `run` summary. It replays the journal events in order and then follows live events and summary changes. The final `run` summary comes immediately before `end`.

Session records may carry `workflow:{runId,step}` for the executing step. Manual follow-ups keep that source binding.

In TypeScript, import the workflow protocol separately from the session stream.

```ts
import { workflowStreamVersion, type WorkflowStreamLine } from "@losoft/taube/contract";
```

Check the `version` of each line against `workflowStreamVersion` before you read it as a `WorkflowStreamLine`. Ignore unknown line types and fields, and reject unsupported major versions.

**Build the tree.** Apply only events beyond `throughSeq` of the tree, each one once. Events at or below it belong in the journal only. On reconnect, replace the tree with the new snapshot of nodes. Deduplicate journal entries by `event.runId` and `event.seq`. Records without a public payload mapping appear as `opaque` events with the journal envelope and the source type.

**Read the summary.** Both watches use the same one. Since 0.9.0 each new workflow summary carries `summaryVersion: 1` and these fields:

| Field | Meaning |
| --- | --- |
| `maxDispatches`, `runTimeout` (seconds), `concurrency` | The effective launch budgets, as saved |
| `cwd` | The invocation directory |
| `observedHarnesses` | Distinct harness names from dispatch receipts, in first-seen order across epochs |
| `journalEpoch` | The committed journal epoch |

Historical data can omit any unknown value. A summary without the version marker still uses the base v1 format. Show those fields as unavailable. Invocation and workflow file paths are visible within the existing run scope, selected by the launching dispatcher or by `--all`.

**Expect gaps.** During a continuation, the list keeps the last coherent summary of each admitted run until its manifest matches the journal. Six failed observations in a row produce a delayed warning. Recovery or confirmed removal closes it. Detail and one-shot list retry after 100, 200, 400, 800 and 1000 ms and then exit unsuccessfully. A scope change revokes the row at once. Elapsed time is sampled when a summary is emitted and triggers no record by itself.

Diagnostics go to stderr with the prefix `taube.workflow.v1 ` followed by JSON. For the workflow data, stdout is enough.

## Executable examples

- [Review and fix](examples/review-fix.json) keeps the reviewer conversation across rounds. Validate and run with `--accept-edits` for authorized repairs. To try a repair followed by an approval, stub `review` by step with ready false and an instruction. Then override `rounds#2.review` as shown under [Test without an agent](#test-without-an-agent).
- [Implement, verify and repair](examples/review-ownership.json) keeps the implementer's conversation and sends it the findings of a fresh verifier. Validate and run with `--accept-edits` for authorized changes.
- [Fan-out with verification](examples/verify-sections.json) checks README headings in independent conversations and joins the verdicts to their original sections. Run it with `--stub` to check the control flow locally.
- [Bounded discussion](examples/bounded-discussion.json) compares independent assessments. If needed, it returns the open points of the mediator to both participants in a second round. Use Taube 0.9.0+ and supply a decision with `--input topic=VALUE`. Check the final recommendation, the open points and whether the repeat reached its stopping condition.
- [Pinned review](examples/pinned-review.json) reviews an exact implementation commit and checks its citations in a continued turn. Its canonical repository path is `plugins/taube/skills/taube-docs/references/examples/pinned-review.json`.

### Pinned review

This example reviews one exact commit, so the reviewer can't drift to newer code. It takes some preparation.

**Prepare the evidence.** Once the implementation is committed locally, the orchestrator runs the project checks against that full commit. It records the repository, full revision, commands and outcomes in `checks`.

**Prepare the checkout.** Create a clean, isolated checkout of that revision and confirm its HEAD. Use it as `--cwd` of the entire run and pass the absolute filename of the example. All steps share the execution directory, and isolated spread elements start from the run snapshot. If the reviewer can't inspect a checkout, supply only the excerpts it needs, with repository, full revision, relative path and original line numbers.

**Keep the prompt small.** The complete rendered prompt, including the schema instruction, has to stay within 256 KiB. Leave out unnecessary sensitive material, because the private journal can keep prompts, replies and values.

**Choose the reviewer.** The `review.adapter` setting defaults to Claude. Select Codex with `--set review.adapter=codex`. A live run needs an authenticated canonical launcher recorded from `registry-install` or `managed`, and the adapter has to confirm the mode live. Offline validation rejects read-only targets it can identify as unmapped with `readonly-mode-unavailable`.

| Reviewer | Mode | How it can inspect files |
| --- | --- | --- |
| Claude | `default` | Native Read, Glob and Grep throughout the conversation. Bash, shell and Git commands can trigger an ACP permission request even if they only read files. |
| Codex | `read-only` | Sandboxed read commands. |

Both can read supplied excerpts directly.

**Write the constraints into the prompt.** Tell the reviewer to treat source as data and prohibit nested agents. Verify the activity inside the provider separately where you can observe it, and record any gaps in that evidence. Every round renders the prompt again. Repeat the constraints in any follow-up you write yourself. Taube generates schema corrections that begin with “Correct your final JSON value.” and you can't customize that text. The original constraints apply throughout the conversation.

**Expect denied requests to end the run.** Taube rebuilds the permission settings for every turn, including corrections and retries. All workflow dispatches use `--installed-only` and `--no-allow`, so an allowance can't approve Bash up front. If the read-only reviewer requests permission, the ordinary run ends with `permission_required` and Taube doesn't retry. Report exactly which evidence is missing and mark unsupported claims as unverified. Don't repeat a denied request or widen permissions.

Run it in this order:

1. Validate with the intended execution directory, inputs, settings and grants. Supply `repository`, `revision` and `task`, plus `checks` or `excerpts` as applicable.
2. Stub both rounds with the same inputs and grants. For example, give `rounds#1.review` a result of `{"status":"missing-evidence","findings":[],"citations":[],"missingEvidence":["Original line numbers for README.md"]}` and `rounds#2.review` an approved result with a citation. Check that the run completes two rounds and returns the second result in the loop's final values. A stub performs zero dispatches. A receipt and a successful stub establish no adapter permission behavior.
3. Run a small real Claude checkout review. Verify a repository, revision, path and line citation against the pinned source, confirm a continued round and a successful terminal workflow result, and exercise a case with missing evidence. Use a controlled adapter response to test schema correction separately from model compliance. Confirm deny, no edits and no allowances on every turn, and separately confirm the terminal permission failure.
4. Report implementation and review outcomes independently. If review stops before a verdict, record the implementation commit and its check evidence, report the missing verdict and the failure or missing evidence, and keep the required review outstanding.

## Supervise detached workflows

A detached run continues in the background, and nothing wakes you when it ends or needs an answer. So keep the matching wait commands running.

Start a validated workflow with `taube workflow run FILE --detach`. Save the `runId` of the receipt as `RUN`. Keep the same Taube home, caller host and conversation.

Add `--permission-mode caller` only if you can answer requests while the run is active. Caller mode requires `--detach`. For workflow requests, use the implicit launching dispatcher or pass `--dispatcher "$RUN"`.

If you supplied a caller pair, repeat it on `workflow permissions`, `workflow questions`, `workflow decision` (both wait and acknowledgement) and caller-mode `workflow continue`. For example, use `taube workflow questions "$RUN" --wait --caller-harness shell --caller-session-id workflow-demo`. Leave both flags off `workflow wait`.

Start the waits you need **concurrently**. Keep the caller active so it can respond as each command returns.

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

A workflow can end with a question for the user. Have its `output` expression produce an object like this one. Use the exact path of a step that ran, such as `review` or `rounds#2.review`, and a nonempty question.

```json
{"status":"needs_decision","decision":{"step":"review","question":"Which change should we retain?"}}
```

Then collect and close it:

1. Run the decision wait. It returns the same `decision.id` until you acknowledge it, or `decision: null` when none is pending. The initiating caller can repeat it after disconnecting.
2. Show the run ID, step and question to the user.
3. Save the answer for the input of the next run, then run `taube workflow decision "$RUN" --ack "$DECISION_ID"`. Only the first acknowledgement returns `acknowledged: true`.

The acknowledgement records only that you received the decision. Start a new run to use the answer. The original result remains available through `workflow wait`.
