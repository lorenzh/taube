# Workflow engine

Status: concept, draft 5. Based on two prototypes in `src/workflow.ts` on the unmerged branch `ccr-5a6f61b5-kvdc50` (last prototype commit [`1dd06ad`](https://github.com/lorenzh/taube/commit/1dd06ad113973a4f72c97c1a54f6464322d69b60)), on three independent evaluations of each, and on three review rounds of the drafts. The second prototype implements this concept; [Second evaluation](#second-evaluation) lists what it confirmed and what it changed.

## Summary

A workflow is a JSON file that chains agent calls. Each agent step is an ordinary Taube dispatch. Between the agent steps, the engine passes typed values, filters and merges them, fans out, joins, branches and loops. The engine itself runs no agent-written code and no shell command.

The main author of a workflow is a coding agent, not a person. An agent that receives a multi-step task writes a workflow for it and starts it without asking. This sets the two hard requirements: an agent must be able to write a correct workflow from a short reference, and a workflow must not give its author more power than single dispatches would.

## Evidence

The prototype was measured in four ways. The numbers are from the prototype branch on 2026-12-06, with Claude as the only logged-in target.

| Evaluation | Result |
|---|---|
| Two runs against Claude, written by the engine's author | 16 replies with an output schema, all matched on the first attempt. A review and fix loop kept both conversations over three rounds. |
| Authoring comparison | Claude wrote three tasks in JavaScript and in JSONata from a one-page reference. All six passed `validate` on the first attempt and gave the same results pairwise against scripted replies. |
| Complex task by an agent that saw only the reference | An audit of the CLI guide against the code: 11 steps, `validate` passed first time, the first run succeeded. 17 dispatches, 391 s, no retry, no schema correction. The verification loop refuted one claim in round 2 that had passed round 1. |
| Blind review of the diff and blind black-box test (over 330 workflows) | The core held: spread, join, conversations across rounds, limits, parallel runs. One critical security defect, about a dozen engine defects and about thirty gaps in the reference. |

The second prototype follows this concept. It was evaluated the same way on the same day:

| Evaluation | Result |
|---|---|
| Complex task by an agent that saw only the reference | A documentation audit with 4 defines, 3 spreads, a loop with state and a self-continuing judge. Three `validate` attempts, then five stub runs to fix the control flow without a dispatch. Three real runs: 3, 8 and 13 dispatches in 42, 51 and 93 s, no retry, no schema correction. All three seeded false claims were found and confirmed; four spot-checked verdicts cited exact lines. |
| Blind black-box test (about 340 workflows, 430 invocations, fake agents only) | 6 of 7 authoring workflows passed `validate` on the first attempt. Limits, signals, stop, corrections, size bounds and exit codes behaved as documented. 3 defects that matter and about 10 small ones. |
| Blind review of the diff | No way out of JSONata to the host in about 55 attempts, no write outside the journal, no orphaned process after a limit or a signal. 3 high, 7 medium and 9 low defects. |

What the evaluations settle:

- **Agents can write the format.** No authoring attempt failed on structure.
- **Output schemas work without constrained decoding.** A prompt suffix and a check are enough for Claude. The correction path is rarely needed, but it must exist.
- **JavaScript expressions cannot stay.** The reviewer ran a shell command as root from a `transform` expression. `node:vm` is not a security boundary. All attempts to leave JSONata failed.
- **Shell through an agent step costs 6 to 10 s per command** and returned correct data.
- **Loop state is the weakest part of the format.** The agent had to guess that a round can read the round before it, and carried its lists by hand. With `state` in the second prototype, the audit agent wrote its loop correctly on the first attempt.
- **Stub runs pay off.** The second audit agent found and fixed five control-flow faults in under a second each, before the first dispatch.
- **JSONata needs care.** Names resolve against the current context, a one-element result collapses to a scalar, and a missing value is silent. The expression model below is built around these three facts; each rule in it was checked with real evaluations.

## Goals

1. An agent writes a correct workflow from one reference page and gets every structural mistake reported before the first dispatch.
2. A workflow gives its author no power beyond dispatching to installed targets under the permission mode of the run.
3. The dispatches that the engine makes are bounded in number, time and width by limits that the workflow cannot raise above engine maximums.
4. A run can be watched, stopped, diagnosed and continued with the tools Taube already has.
5. A workflow can be stored in a project and reused by name, for example from a skill.

## Non-goals

- A general programming language. Control flow is data; expressions are pure.
- A shell step. Shell commands run inside an agent step under that dispatch's permission mode. See [Open questions](#open-questions).
- A scheduler across machines or a long-running service. A run is one local process.
- Human approval of a workflow before it starts. The limits and the permission mode are the guard.
- A sandbox for the agents that a step starts. What an agent may do is decided by its target and the permission mode, as for any dispatch. An agent step can itself call Taube; see [Security model](#security-model).

## Design principles

- **One executing step kind.** Only an agent step does work in the world. Everything else is control flow or a pure expression.
- **Plan before run.** Every check that can be made without a dispatch is made by `validate`, and `run` starts with the same checks.
- **Fail closed.** An unknown key, an unsupported schema keyword, an unknown target, an unknown name or an unclassified failure is an error, not a silent default.
- **A truncated result never reports success.** A limit that is hit fails the run. A spread fails unless every element succeeded, or the author set a lower bar.
- **Reuse Taube.** A step is a session. Stopping, turn history, permissions and the monitor work on it unchanged.

## The format

```json
{
  "version": 1,
  "inputs": { "issue": "number" },
  "limits": { "maxDispatches": 20 },
  "define": { "open": "function($r) { [ $r.findings[severity != 'low'] ] }" },
  "steps": {
    "impl": { "agent": "claude", "prompt": "Implement issue #${$inputs.issue}." },
    "rounds": {
      "repeat": { "max": 3, "until": "$count($open($review)) = 0" },
      "steps": {
        "review": {
          "agent": "codex",
          "readOnly": true,
          "continue": "review",
          "prompt": "Review the branch. Round ${$round}.",
          "schema": {
            "type": "object",
            "required": ["findings"],
            "properties": {
              "findings": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": ["file", "severity", "text"],
                  "properties": {
                    "file": { "type": "string" },
                    "severity": { "enum": ["high", "medium", "low"] },
                    "text": { "type": "string" }
                  }
                }
              }
            }
          }
        },
        "fix": {
          "when": "$count($open($review)) > 0",
          "continue": "impl",
          "prompt": "Fix these findings: ${$json($open($review))}"
        }
      }
    }
  },
  "output": "{ 'rounds': $rounds.count, 'approved': $rounds.done, 'open': $open($rounds.last.review) }"
}
```

The format has a machine-readable JSON Schema, shipped with Taube. `validate` validates a file against it first. Unknown keys and wrong types are rejected there, and the reference for authors is generated from the same source.

### Top level

| Key | Meaning |
|---|---|
| `version` | Format version. Required. The engine rejects a version it does not know. |
| `inputs` | Declared inputs: `"NAME": "string"`, `"number"`, `"boolean"` or `"json"`, or `{ "type": ..., "default": ... }`. An input without a default is required. |
| `limits` | Limits for this run. Each has a default and an engine maximum. See [Limits](#limits). |
| `define` | Named JSONata functions, callable as `$name` in every expression. |
| `steps` | The steps, run in the order written. |
| `output` | Expression for the run's result. Default: an object with the value of every top-level step that ran. |

### Steps

A step is identified by one key: `prompt` (agent step), `transform`, `repeat` or `workflow`. Every step may have `when`.

| Kind | Fields | Value |
|---|---|---|
| Agent | `prompt`, `agent`, `schema`, `continue`, `spread`, `minOk`, `worktree`, `model`, `effort`, `readOnly`, `timeout`. `agent` is required unless `continue` names another step. | The reply text, or the parsed JSON value when `schema` is set. With `spread`: see [Spread and join](#spread-and-join). |
| Transform | `transform` | The value of the expression. |
| Loop | `repeat: { max, until, state }`, `steps` | `{ count, done, last, state }`. |
| Sub-workflow | `workflow` | The sub-workflow's `output`. |

**Step IDs** are identifiers (`[A-Za-z_][A-Za-z0-9_]*`), unique in the whole file including nested steps. An ID must not be `inputs`, `item`, `index`, `round`, `state`, `__proto__`, `constructor` or `prototype`, and must not equal the name of a JSONata built-in function or of a `define` entry, because a step value is read as `$ID`. `validate` rejects a JSON object with a duplicate key.

**`when`** is evaluated once, before anything else of the step, and skips the step when it is false. A skipped step has no value. See [Empty and absent values](#empty-and-absent-values).

### Expressions

Expressions are JSONata, the only expression language. The expression fields are `when`, `transform`, `spread`, `until`, `state.init`, `state.next`, `workflow`, the top-level `output` and each `define` entry. `prompt` is a template that contains expressions.

**Everything is a variable.** An expression reads `$inputs` and the value of a step as `$stepId`. Inside a spread it also reads `$item` and `$index`, inside a loop `$round` and `$state`. Nothing is bound as a field of the input context.

A bare name in JSONata is resolved against the current context, so inside a predicate it would mean a field of the element, not a step. A variable is lexical and means the step everywhere. `validate` checks every reference:

- A bare name that has nothing to read is a `validate` error: `review.findings`, `$count(findings)` or `when: "a = 1"` at the top of an expression. Inside a path step, a predicate or a sort term a bare name is a field of the element and is allowed. In the second prototype this check was missing at first, and `when: "a = 1"` skipped a step in silence.
- `$round` outside a loop is a `validate` error, because there it would be the JSONata function of that name.
- Every `$name` must be a built-in, a `define` name, a lambda parameter, a `:=` binding in an enclosing block, or a value in scope at that step. A reference to a later step, a misspelled step and `$inputs.x` for an undeclared input are `validate` errors.
- `$eval` is not available. `$now`, `$millis` and `$random` are not available either: an expression's result depends only on the values it reads. This keeps stub runs and resume deterministic.

**Readability.** An expression may be written as an array of strings; the engine joins them with newlines. JSONata comments and `( $a := ...; ... )` blocks work as usual. `define` holds functions that several expressions share. Each entry is one function literal, `function($a) { ... }`; `validate` rejects any other expression, because it would be evaluated when the evaluator starts, outside every bound. A `define` body may use its parameters, built-ins and `define` entries written before it, nothing else; `validate` checks this, because such a function would otherwise read an empty value in silence.

**Added functions.**

| Function | Result |
|---|---|
| `$json(value)` | JSON text of any value, including a string with its quotes. |
| `$chunk(array, size)` | The array split into arrays of at most `size` elements. Always an array of arrays; a single value counts as an array of one. |

**Values.** A value that leaves an expression must be JSON: a non-finite number or a function fails the step that produced it. The same holds for an agent reply and for an input.

**Truthiness** in `when` and `until` follows JSONata's `$boolean`: `false`, `null`, `0`, `""`, an empty array, an empty object and an array of only such values are false. An empty result is false.

**Supported syntax.** The reference check knows blocks, lambdas, predicates on any expression, and the `@$v` and `#$i` bindings of a path. Inside a prompt placeholder, a JSONata comment and a regex literal that contains a quote or a brace are not supported; put such an expression in a `transform`.

**Evaluation.** The engine evaluates all expressions of a run in one worker thread that it starts with a memory limit. An evaluation carries the values that the expression reads, and no others. The worker checks the size of a result before it returns it: 1 MB, or 8 MB for the list of a `spread`. This holds for every expression field, including `state`, `when` and `until`, so an oversized value reaches neither the engine nor the journal. A worker that dies three times before it answers fails every waiting evaluation. The 1 s watchdog starts when the worker reports that an evaluation began, not when it was queued. On a timeout or when the worker dies, the engine fails only the evaluation that overran, starts a new worker, restores the values from the event log and runs the queued evaluations again.

### Empty and absent values

JSONata does not distinguish a step that was skipped, a path that does not exist and a filter that matched nothing. All three give the empty result, and `$exists` is false for all three. The engine does not pretend otherwise. The rules:

1. **Inside an expression**, a skipped step reads as empty, like a missing field. `$count($x) = 0` is true for a skipped step `$x`. Use `$exists($x)` to supply a fallback.
2. **Where a value leaves an expression**, empty is an error: in a prompt placeholder, as the value of a `transform`, in `state.init` and `state.next`, and in `output`. The message names the skipped steps that the expression reads.
3. **`spread` normalises.** A single value is a list of one, and an empty result is an empty list, unless the expression reads a skipped step: then the step fails with that step's name.
4. **Wrap a list in `[ ... ]`.** A filter yields nothing for no match and a bare element for one match. `[ $claims[severity = 'high'] ]` is always a list: `[]`, `[x]` or `[x, y]`. An object constructor drops a key whose value is empty, so every list in an object is written this way. A loop's `state.next` must produce every key that `init` produced; a missing key fails the step with the key's name.

A misspelled name is not an absence: it is a `validate` error.

### Prompts

A prompt is a text or an array of lines that the engine joins with newlines. In a prompt, `${expression}` inserts a string as it is and any other value as JSON. `$${` writes a literal `${`. The scanner knows JSONata string literals, so a brace inside a quoted string does not end the placeholder.

A prompt that renders to an empty text, or to more than 256 KB, fails the step before any dispatch.

### Output schemas

`schema` is a JSON Schema in a fixed subset: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties` (boolean or schema), `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`, and `description`, which is not enforced but tells the agent what a field means. `validate` rejects every other keyword and every unknown `type` name. The root must be an object or an array. The subset is small on purpose: an agent must be able to predict what is enforced.

For a step with `schema`, the engine appends an instruction and the schema to the prompt. In the reply it looks at the top-level JSON objects and arrays with a string-aware scan. **Only the last one counts.** If it matches the schema it is the value; if not, the engine asks for a correction. A quoted example earlier in the reply is never chosen, also when the final answer is invalid: the second review turned an invalid final answer into "no findings" this way. A balanced span that is not JSON is skipped as a whole, so a fragment inside prose or inside a broken value is never taken. The scan is linear in the size of the reply.

When the last value does not match, the engine sends its faults, or "no JSON object or array found", as a follow-up into the same conversation, up to `limits.schemaRetries` times. Each correction counts as a dispatch.

### Conversations

By default an agent step opens a fresh conversation. `"continue": STEP_ID` sends the prompt as a follow-up instead.

One rule covers every case: **`continue: X` follows up the conversation that step X last used in this run.** The conversation is shared by every step that continues it, in execution order, across rounds of any enclosing loop.

- When X is another step, the continuing step has no `agent`, `model` or `effort`: it inherits them from the conversation. If X has no conversation yet, because it was skipped or has not run, the step fails.
- A schema correction and a repeated attempt of a follow-up go into the same conversation. After `workflow continue` continued a step, the continued conversation is the one that X last used.
- When X is the step itself, the step keeps its own conversation across loop rounds. In its first execution it opens one. `validate` rejects this outside a loop.
- X must be the step itself or an earlier agent step in the same workflow file, and not a step with `spread`. A step with `spread` cannot have `continue`.

The journal records the conversation ID and the Taube session ID of every dispatch.

### Spread and join

`"spread": EXPRESSION` on an agent step runs it once per element, in parallel up to `limits.concurrency`. `$item` and `$index` are in scope of the step's prompt. `when` is evaluated once for the whole step, as everywhere; to leave elements out, filter in the `spread` expression.

The value of a spread step keeps every element with its input:

```json
{
  "ok": [ { "index": 0, "item": "src/a.ts", "value": { "findings": [] } } ],
  "errors": [ { "index": 1, "item": "src/b.ts", "error": "adapter exited" } ]
}
```

A join is a transform over `ok`: `[ $reviews.ok.value.findings[severity = 'high'] ]`. Because each entry carries its `item`, a join never depends on the agent echoing an ID, and a failed element can be named or carried on: `$reviews.errors.item`.

- A failed dispatch, a failed schema check and an expression error in one element end in `errors`. The other elements keep running.
- **By default every element must succeed, or the step fails.** `"minOk": N` lowers the bar to N successful elements; then the run goes on with the errors in the value, and the workflow must deal with `errors` itself: an element that failed was not processed. From phase 2, a run that failed on a spread is continued with `workflow continue`, which runs only the failed elements again.
- A spread over an empty list succeeds with empty lists. With `minOk` of 1 or more it fails and says so; guard the step with `when`.
- A limit that is hit inside a spread fails the run. See [Failure](#failure).

Only agent steps can be spread in version 1. See [Open questions](#open-questions).

### Loops

```json
"verify": {
  "when": "$count($claims) > 0",
  "repeat": {
    "max": 3,
    "state": {
      "init": "{ 'open': [ $claims ], 'refuted': [], 'changed': true }",
      "next": [
        "(",
        "  $no := $refute.ok[value.refuted].item.id;",
        "  {",
        "    'open': [ $state.open[$not(id in $no)] ],",
        "    'refuted': [ $append($state.refuted, $state.open[id in $no]) ],",
        "    'changed': $count($no) > 0",
        "  }",
        ")"
      ]
    },
    "until": "$not($state.changed) or $count($state.open) = 0"
  },
  "steps": {
    "refute": {
      "agent": "claude",
      "readOnly": true,
      "spread": "$state.open",
      "prompt": "Try to refute this claim: ${$json($item)}",
      "schema": {
        "type": "object",
        "required": ["refuted", "reason"],
        "properties": { "refuted": { "type": "boolean" }, "reason": { "type": "string" } }
      }
    }
  }
}
```

The join reads the claim from `item`, so it does not depend on the agent repeating an ID. The example keeps the default that every element must succeed: with `minOk`, a claim whose check failed would leave the loop as if it had survived.

A round runs the inner steps in order, then evaluates `state.next`, then `until`.

| Name | Where | Meaning |
|---|---|---|
| `$round` | Inner steps, `next`, `until` | The number of the current round, from 1. A nested loop has its own `$round`; the outer one is in scope again after the inner loop. |
| `$state` | Inner steps, `next`, `until` | The loop state. `init` sets it before round 1. Inner steps and `next` see the state from the start of the round. `next` replaces it. `until` sees the new state. |
| Inner step IDs | Later inner steps, `next`, `until` | Values of the current round only. |

- A round cannot read the round before it except through `$state`. Whatever must survive a round is put into the state by `next`.
- `state` is optional. With `next`, `init` is required.
- `until` is optional; without it the loop runs `max` rounds. `until` is tested after a round, never before round 1. A loop that may have nothing to do gets a `when`.
- The loop ends when `until` is true (`done: true`) or after `max` rounds (`done: false`). Reaching `max` is not a failure: the workflow decides what an unfinished loop means.
- The value is `{ count, done, last, state }`. `last` holds the inner step values of the final round. Inner step values are not visible after the loop except through `last`.
- Loops nest at most three deep, sub-workflows included.

A loop without `state` of its own reads the `$state` of an enclosing loop.

### Sub-workflows

`"workflow": EXPRESSION` runs a workflow that an earlier step produced, typically a planning agent with a `schema`.

- The expression must yield a workflow object. The engine checks it when the step runs, before the sub-workflow's first dispatch, with the same checks as `validate` and with the outer values in scope at that moment. `validate` of the outer file lists the step as "checked at run time".
- The sub-workflow reads the outer values, including `$inputs`. A step ID in it must not equal an outer name in scope.
- It cannot declare `inputs`, `limits`, `version` or `define`. It can call the outer `define` functions. It shares every limit and counter of the run; a `timeout` and a `repeat.max` in it are checked against the limits of the run.
- It may only use targets that agent steps of the outer file use.
- **A sub-workflow cannot edit unless the `workflow` step sets `"readOnly": false`.** Its text comes from an agent, so read-only is the default. Draft 4 derived this from the step that produced the text; both blind evaluations lost that property through one `transform`, and tracking it through every value is not worth its cost. The author of the outer file decides.
- `continue` cannot cross the boundary. A step that continues itself needs a loop inside the sub-workflow.
- Its value is its `output`, or the object of its top-level step values. A failing step in it fails the `workflow` step; the path in the error is `outer/inner`.
- Sub-workflows nest at most two levels.

## Execution

### Dispatch

Every agent step is a child `taube dispatch` under one dispatcher per run, `wf-RUNID`.

- A dispatch that opens a conversation gets a request ID from a run-wide counter (`d0001`). Every attempt takes a new counter value, because Taube registers the ID before it starts the adapter. A follow-up cannot carry a request ID in Taube; the engine identifies it by the Taube session ID in its result. The journal maps both to the step path. No ID is derived from a step path.
- `model`, `effort` and the working directory are passed when a conversation opens. A follow-up keeps them.
- `validate` and `run` check every `agent` name against the installed targets: an adapter on `PATH`, a private install or a registry overlay entry with a command. `run` never starts an npx or uvx fallback. A target that is not installed fails with the install command. Where Taube has a cached list of a target's models and efforts, `validate` checks `model` and `effort` against it.

### Permissions

The permission settings come from the `workflow run` call, never from the workflow file.

| Setting | Effect |
|---|---|
| Default | `deny`: a step that asks for permission fails. Read-only work runs. |
| `--accept-edits` | Each step requests the target's accept-edits mode, as `dispatch --accept-edits` does. This is what a workflow with implementing steps needs. |
| `--permission-mode caller` | The calling agent answers requests. See [Caller-mode permissions](#caller-mode-permissions). |

A step can only narrow: `"readOnly": true` runs that step in deny mode without accept-edits, whatever the run was given. A reviewer or verifier step is marked this way. `readOnly` means that the step is granted no permission. What a target does without asking, such as writes inside its own sandbox, is up to the target.

The engine passes the permission mode and the accept-edits setting of the step explicitly on every dispatch, also on a follow-up. A read-only step that continues an editing conversation therefore runs without edit rights, and an editing step that continues a read-only conversation gets them.

### Working directories

Steps that run one after another can share a directory: `impl` writes, `review` reads, `fix` writes on. Agents that write at the same time cannot: they overwrite each other's files, see half-written changes and run tests against a mix. In a run that is the elements of a spread, and outside it two runs in the same directory. Worktrees come from Taube's dispatch in its own git worktree (#152).

| Setting | Effect |
|---|---|
| Default | Every step runs in `--cwd`. |
| `workflow run --worktree` | The run gets its own worktree, `.worktrees/RUN` on the branch `taube/RUN`, from the `HEAD` of `--cwd`. Every step runs there; the caller's checkout stays untouched. The worktree stays after the run, and the result names its path and branch. Outside a git repository the run fails before the first step. |
| `"worktree": true` on a spread step | Each element runs in its own worktree, `.worktrees/RUN.STEP.INDEX` on `taube/RUN.STEP.INDEX`. Needs `--worktree` on the run. |
| `"worktree": "shared"` on a spread step | The elements share the run's directory. The author accepts parallel writes explicitly. |

- **A spread that can write needs a decision.** When the run is given `--accept-edits` or caller mode and a spread step is not `readOnly`, `validate` and `run` reject it unless the step sets `worktree`. A read-only spread needs nothing. This is the rule of group dispatch (#158), where `--accept-edits` with several targets needs `--worktree` or `--shared-cwd`.
- **Base of an element worktree.** A worktree starts from a commit, and the edits of earlier steps are not committed. Before a spread with `"worktree": true`, the engine therefore commits the state of the run worktree on the run branch (`taube: state before STEP`) and starts every element from that commit. This is why element worktrees need the run itself in a worktree: the engine never commits in the caller's checkout.
- **Values.** Every element of `ok` and `errors` has `worktree: { path, branch }`. The engine does not merge. A later step does, for example an agent step in the run worktree that is told to merge `${$map(extract.ok, function($e) { $e.worktree.branch })}`, or the caller after the run.
- **Conversations.** A step with `continue` runs in the directory of the conversation it continues, also inside an element worktree.
- **Sub-workflows** run in the directory of their `workflow` step.
- **Cleanup.** Worktrees are kept after the run, as in #152. `taube sessions prune` removes the worktrees of pruned runs that have no changes left; branches with commits stay.

### Failure

| Event | Effect |
|---|---|
| A step fails | The run fails. No later step runs. The result has `error` with the step path. |
| A spread element fails | The element goes to `errors`. The step fails unless `minOk` is met. |
| A dispatch fails before the prompt was delivered, for a transient reason (the adapter did not start, the transport closed) | The engine sends the same dispatch again, up to `limits.retries` times. For a follow-up that is the same follow-up into the same conversation. |
| A dispatch ends without a result, for example because its process was killed | No retry. Missing output is never proof that the prompt was not delivered. |
| A dispatch fails after the prompt was delivered | No automatic retry. The agent may already have changed files. From phase 2, `workflow continue` continues the conversation. |
| A dispatch fails for a permanent reason (unknown model, authentication, permission required or rejected, empty prompt, caller error, unsupported follow-up) or for a reason the engine cannot classify | No retry. |
| A limit is hit | The run fails with `limit_reached` and the name of the limit, also inside a spread and inside a loop. Running dispatches are stopped. |
| A dispatch exceeds its timeout | The engine interrupts the child dispatch it owns. The step fails. |

A step that succeeded after a retry has no `error` in its record. The record counts `dispatches`, `retries` and `schemaRetries`; the journal has every attempt.

**The result is printed only after every child dispatch has exited and the journal is closed.** No event follows `run_finished`.

### Limits

| Limit | Default | Maximum | Bounds |
|---|---|---|---|
| `maxDispatches` | 50 | 200 | Every dispatch: first attempts, retries, schema corrections. |
| `concurrency` | 4 | 8 | Dispatches in flight. At least 1. |
| `maxSpread` | 20 | 50 | Elements of one spread. At least 1. |
| `maxRounds` | 5 | 20 | `max` of any loop. |
| `retries` | 1 | 3 | Fresh attempts per dispatch. |
| `schemaRetries` | 2 | 5 | Corrections per step execution; in a spread, per element. |
| `stepTimeout` | 1800 s | 7200 s | One dispatch. A step's `timeout` can only be lower. At least 1. |
| `runTimeout` | 7200 s | 28800 s | The whole run. At least 1. |

All times in a workflow are whole seconds.

Fixed bounds that a workflow cannot set:

| Bound | Value |
|---|---|
| Steps in one file | 200 |
| Step executions per run, sub-workflows included | 10 000 |
| Loop nesting | 3 |
| Sub-workflow nesting | 2 |
| One step value, one reply, one spread element value, one loop state, the `output` | 1 MB |
| The whole value of one spread step | 8 MB |
| One rendered prompt | 256 KB |
| One expression evaluation | 1 s |
| Journal of one run | 256 MB |

The run-wide bounds (step executions, nesting, the whole spread value, the journal) fail the run with `limit_reached`, like a limit. The per-value bounds (one prompt, one value or reply, one evaluation) fail the step, or in a spread the element, like any step error.

`validate` rejects a limit above its maximum and an unknown limit name. The maximums are engine constants. A person can change them in Taube's configuration, never a workflow.

### Run lifecycle

A run is `running`, then `completed`, `failed` or `interrupted`.

- The engine writes the journal with status `running` and its process owner before the first step. If it cannot create the journal, it fails at once.
- On SIGINT, SIGTERM or SIGHUP the engine interrupts every child dispatch, waits for them, marks the run `interrupted`, prints the result and exits 130.
- A run whose engine was killed keeps `running` in its journal. `workflow status` detects the dead owner, as `taube sessions` does for a session, and reports `interrupted`. The owner is identified by process ID, boot time and start time, never by the process ID alone: `workflow stop` signals that process. `workflow stop` then stops every running session of the run's dispatcher. On a live engine, `workflow stop` signals the engine, so the run ends `interrupted` and prints its result.

### Journal

Each run has a directory `workflows/RUNID/` under the Taube home, mode 0700, with files mode 0600:

- `run.json`: the workflow, the inputs, the permission settings, the status, the process owner and the totals. Replaced atomically.
- `events.jsonl`: one line per event, appended.

Events are `run_started`, `step_started`, `dispatch_started` (with the rendered prompt), `dispatch_finished` (with the raw reply, the session and conversation IDs, the failure code, the delivery flag, the reported model and the duration), `schema_retry`, `step_finished` (with the value), `state_changed`, `limit_reached` and `run_finished`. The phase 1 specification fixes the fields.

A path names a step with its round and element: `verify#2.refute[1]`, and `work/part` for the step `part` of the sub-workflow that the step `work` runs.

An append-only log removes the rewrite of the whole journal after every step, which made the prototype's run time grow with the square of the step count. It is the base for resume, for restoring the expression worker and for a live view. `taube sessions prune` removes the journals of finished runs together with their sessions.

### Result and progress

`workflow run` prints exactly one JSON document on stdout in every case, also for an invalid file, a usage error and an interrupted run:

```json
{
  "runId": "wf-…",
  "status": "completed",
  "output": {},
  "error": null,
  "problems": [],
  "totals": { "dispatches": 17, "retries": 0, "schemaRetries": 0, "ms": 391000 },
  "steps": [ { "path": "inventory", "status": "completed", "dispatches": 1, "ms": 203000 } ],
  "journal": "/…/workflows/wf-…"
}
```

A document for an invalid workflow or a usage error has `runId: null` and the `problems`. Step values are not in the result; they are in the journal and in `workflow status RUN --values`. The step list is in workflow order with rounds and elements nested, not in completion order.

On stderr the engine prints one line when a step starts and when it ends, and a heartbeat with the elapsed time for a dispatch that runs longer than 30 s.

Exit codes: 0 completed, 1 failed, 2 invalid workflow, input or usage, 130 interrupted.

## Commands

Every command is a subcommand of `taube workflow`. The names follow `taube sessions`, where one exists: `stop` and `continue` mean for a run what they mean for a session. `validate` was `plan` in the prototypes; the name says that nothing runs. The command `workflow continue` and the step key `continue` are different things: the command continues a run, the key continues a conversation.

| Command | Purpose | Phase |
|---|---|---|
| `taube workflow validate (FILE \| NAME \| -) [--input NAME=VALUE ...] [--cwd DIR]` | Check a workflow and its inputs. Print the steps, targets, limits and the dispatch bound, or the problems. | 1 |
| `taube workflow run (FILE \| NAME \| -) [--input NAME=VALUE ...] [--cwd DIR] [--accept-edits] [--worktree]` | Run a workflow. With `--worktree` in its own git worktree, see [Working directories](#working-directories). | 1 |
| `taube workflow run ... --stub [FILE]` | Run without dispatches. | 1 |
| `taube workflow status [RUN] [--values]` | Show one run from its journal, or list runs. | 1 |
| `taube workflow stop RUN` | Stop a run and its dispatches. | 1 |
| `taube workflow journal RUN [--tail N]` | Print the events of a run, oldest first, as one JSON document. | 1 |
| `taube workflow continue RUN` | Continue a failed run. From phase 3 also an interrupted run and a run whose engine was killed. | 2 |
| `taube workflow run ... --detach`, `taube workflow wait RUN` | Run in the background and collect the result. | 2 |
| `taube workflow permissions RUN [--wait]` | List pending permission requests of all steps of a run. | 2 |

**`validate` output.** `{ ok, problems, steps, targets, limits, dispatchBound }`. A problem is `{ path, rule, message }`, and a message names one rule and what to write instead. `dispatchBound` is the sum over agent steps of (1 + `retries`) × (1 + `schemaRetries`), multiplied by `maxSpread` for a spread and by `max` for each enclosing loop. It is reported uncapped next to `maxDispatches`, with a warning when it is larger. With a sub-workflow step it is unknown. A step behind a `when` counts in full: the bound is the worst case of one run, not an expected cost.

**Inputs.** `--input NAME=VALUE`, once per declared input. `string` takes the text as it is. `number` needs a finite JSON number, `boolean` needs `true` or `false`, `json` needs valid JSON. A repeated name, an undeclared name and an invalid value are errors with the name in the message.

### Stub runs

A stub run is how an agent tests loop, filter and branch logic before it spends a dispatch. Every agent step returns the smallest value that matches its schema, or a fixed text. The smallest value of an array schema is an empty array, so a spread after it runs zero times; a real test of the control flow needs a file. A value from the file is used for every element of a spread and in every round of a loop. With a file, the author gives one value per step ID:

```json
{ "review": { "findings": [ { "file": "a.ts", "severity": "high", "text": "x" } ] } }
```

Every round and every spread element gets the same value, so a loop with a stub that keeps `until` false runs `max` rounds. Two stub runs, one with an empty and one with a non-empty value, cover both branches. A stub run uses the same limits and writes a journal marked `stub`.

### Named workflows

`taube workflow run NAME` runs `.taube/workflows/NAME.json` of the project root that Taube records for the call, the same root it uses for aliases. `plugin:NAME` runs a workflow that an installed Taube plugin ships. A bare name never resolves to a plugin, so a project file cannot silently replace the workflow that a plugin's skill names. A name is an identifier; an argument with `/` or `.json` is a file.

A project skill can then be one sentence: start workflow `review-fix` for the issue. The workflow skills of issue #137 can ship as a short skill plus a workflow file.

### Continuing a run

`workflow continue RUN` continues a failed or interrupted run from its event log:

- A finished step keeps its value, and so does a finished spread element.
- A dispatch that failed before the prompt was delivered runs again.
- A dispatch that failed or was interrupted after delivery is continued in its conversation with `taube sessions continue`. The engine sends the pending text explicitly: the correction for an open schema correction, otherwise a request to finish the step.
- The run keeps its ID, its counters and its limits. `workflow continue` refuses when the run is `completed` or still running.
- A step that failed for a permanent reason fails again unless its cause was removed. `workflow continue` names such steps before it starts.

This is also how the calling agent retries after a spread failed: it reads the errors in the result and calls `workflow continue`. A run that completed with tolerated errors (`minOk`) is final.

### Caller-mode permissions

The user's decision is that the calling agent answers permission requests. A foreground run cannot offer this: the caller is blocked in `workflow run`, and Taube fails a request that nobody answers within 60 s. Phase 1 therefore rejects `--permission-mode caller` with a message that names `--accept-edits`. Phase 2 adds it together with `--detach`: the caller starts the run in the background, polls `workflow permissions RUN --wait`, answers with the existing `taube sessions permission`, and collects the result with `workflow wait RUN`.

### Visibility

A run is a dispatcher, and its steps are its sessions. `taube sessions --dispatcher wf-RUNID`, `sessions watch` and Taube Monitor show them without a format change. Each session record gets one added field, `workflow: { runId, path }`, so a view can group and label steps. The field is additive; the session watch and turn streams stay compatible.

## Changes that Taube needs first

The engine depends on five things that `taube dispatch` cannot do today.

| Change | Why |
|---|---|
| A `failure.code` for every failure class in the dispatch result: `auth_required`, `model_unavailable`, `effort_unavailable`, `prompt_empty`, `adapter_launch_failed`, `adapter_exited`, `transport_closed`, `stop_reason`, `load_unsupported`, next to the permission and caller codes that exist | Today only permission and caller failures carry a code. Without codes the engine cannot classify, and it retried failures that can never succeed. |
| `promptDelivered: true \| false \| null` in the dispatch result | A fresh attempt is only safe when the agent never saw the prompt. |
| A follow-up can switch accept-edits on or off | A follow-up cannot pass `--accept-edits` today. A fix round would lose the edit mode, and a read-only step that continues an editing conversation could not drop it. |
| A way to dispatch to installed targets only | `dispatch` starts registry entries through npx or uvx. In the blind test, a step with an unknown agent name installed and started a real adapter. |
| A dispatch in its own git worktree (#152) | Spread elements that write at the same time need separate directories. See [Working directories](#working-directories). |

Until the codes exist, the engine treats every failure as permanent.

## Security model

Most guards are stated where they apply: no host access from expressions, engine maximums on limits, permission settings from the `run` call only, installed targets only, signal handling. Four threats have no other home:

| Threat | Guard |
|---|---|
| An agent step starts workflows or dispatches of its own | Not prevented. An agent with a shell can call Taube, with a fresh budget. The engine exports the run ID and a depth to its children, and `workflow run` refuses to start at depth 2. This stops accidents, not an agent that unsets the variable. The bound in goal 3 is on the engine's own dispatches. |
| A prompt injection in one step's output steers a later step | Not solved by the engine. A value from one agent is text in the next prompt, as in any hand-written chain. Typed outputs narrow what flows on, `readOnly` limits what a misled step can do, and the reference tells authors to pass fields, not whole replies. |
| A project file replaces a plugin's workflow | A bare name resolves in the project only; plugin workflows need `plugin:NAME`. |
| Another local user reads prompts and replies | Journal directory 0700, files 0600. |

## Teaching agents the format

- A reference page in `plugins/taube/skills/taube-docs/references/workflow.md`, linked from `docs/`. It holds what an author can run into: the keys, the variable rule, the four rules on empty values, the loop scopes, the spread value, the schema subset, the commands and the result. It leaves out the engine's internals: failure classification, the extraction scan, the journal events. Target length: two pages plus two complete examples (review and fix, fan-out with verification).
- A skill `taube-workflow` that says when to write a workflow (several dependent steps, a fan-out, a review loop) and the order of work: write, `validate`, `run --stub`, `run`.
- Problem messages are written for an agent: path, rule, and what to write instead.

## Phases

| Phase | Content | Done when |
|---|---|---|
| 0. Taube | The five changes in [Changes that Taube needs first](#changes-that-taube-needs-first) | Each has a test in the dispatch suite. |
| 1. Safe core | Format schema, JSONata with variables and the reference check, worker evaluation, empty-value rules, agent steps with `schema`, `continue`, `readOnly`, `spread` with the new value, `transform`, `when`, loops without `state`, `define`, `$json`, `$chunk`, expression arrays, limits and fixed bounds, classified failures, lifecycle and signals, journal, result, `validate`, `run` with `--accept-edits`, `--worktree` and `--stub`, worktrees per spread element and the rule for spreads that can write, `status`, `stop` | Every defect of the blind review and test has a test that fails on the prototype. A second blind test finds no defect of the same classes. |
| 2. Authoring | Loop `state`, sub-workflows, named workflows, `workflow continue` of a failed run, `--detach`, `wait`, `permissions`, reference page, `taube-workflow` skill | An agent with only the reference solves the audit task and one task with loop state, each within two runs. The same measurement on Codex. |
| 3. Operations | `workflow continue` of an interrupted run and of a killed engine, the `workflow` field in session records, monitor grouping, journal pruning | A killed run resumes without repeating a finished dispatch. |
| Later | Spread over a block of steps, parallel scheduling of independent steps, a guarded shell step | Decided by measurements from phases 1 to 3. |

Phase 1 replaces the prototype's `src/workflow.ts`. The prototype is a throwaway and must not be merged: it contains the JavaScript sandbox escape. Its tests are the starting point for the phase 1 tests.

## Decisions and rejected alternatives

| Decision | Alternative | Why not |
|---|---|---|
| Declarative JSON graph | A script, as in Claude's Workflow tool | A script cannot be checked or bounded before it runs, and its author here is an agent that may have read hostile text. |
| A spread that can write needs `worktree`; the engine never merges | Shared directory by default, or an automatic merge | Parallel writers in one checkout break each other's files and tests. A merge can conflict, and resolving a conflict is the work of an agent or a person, so a later step or the caller does it. |
| JSONata only | JavaScript in `node:vm` | Escaped in the review. A real isolate is a heavy dependency. |
| JSONata only | Both languages | Two semantics for truthiness, absence and strings. The reference doubles. |
| Step values as `$variables` | Step values as fields of the context, as in the prototype | A bare name inside a predicate or mapping resolves against the element. The example in draft 1 computed a wrong state and ended the loop after one round. References could not be checked. |
| Explicit `state` | Inner values persist into the next round | Worked by accident in the prototype and had to be guessed. |
| `state` only | `state` and `prev` | `prev` was ambiguous in `until` and offered nothing that `next` cannot put into the state. |
| Spread value with `ok` and `errors` and the item in each entry | An array with error markers; or successful values only | Markers needed a check in every consumer. Values alone lose which input failed, and a join then drops items silently. |
| A spread fails unless all elements succeed | At least one must succeed | 49 failures of 50 would report success. Tolerance is the author's explicit choice. |
| `when` once per step, also on a spread | `when` per element | A spread step could never be skipped as a whole, and a third list was needed in its value. A filter in the `spread` expression does the same. |
| One `workflow continue` | `workflow continue` and `retry RUN STEP` | Rerunning a step of a completed run would repeat the agent steps after it. With a failing spread, retry is resume. |
| `continue: STEP_ID` with one run-time rule | `session: "keep"`; rules about guarded `when` | A magic word collides with a step ID. A rule that `validate` cannot decide gets implemented twice. |
| `schema` on a step, `output` at the top | `output` for both | One was a schema, the other an expression. |
| Small schema subset, rejected otherwise | A full JSON Schema validator | A dependency, and agents cannot predict a large surface. Silent ignoring was a defect. |
| No automatic retry after delivery | Retry every failed dispatch | A second attempt after an agent edited files is not safe. |
| Event log | One JSON file rewritten per step | Quadratic cost, no crash safety, no base for resume. |

## Second evaluation

The second prototype was built from draft 4 and evaluated by three independent agents. This section records what changed and what is still open in the code.

Fixed in the prototype and stated in this draft:

| Finding | Source | Change |
|---|---|---|
| A variable inside a predicate on a parenthesised expression was neither checked nor passed to the evaluation, so `($list)[score > $n]` gave an empty list in silence | Audit agent | The reference walk visits predicates, stages and groups on every node. |
| A `define` entry that is not a function could spin forever when the evaluator started; signals and `runTimeout` had no effect | Review | A `define` entry must be a function literal. A worker that keeps dying fails the waiting evaluations. |
| A dispatch that was killed after delivery was sent again in a new conversation | Review | Only a dispatch that reported a result can count as not delivered. |
| Loop state had no size bound: 1.8 GB of memory and a 254 MB journal from a workflow without a dispatch | Review | The worker bounds every result before it returns it. |
| An invalid final answer was replaced by an earlier example in the reply | Review | Only the last top-level value counts. |
| Bare names passed `validate` | Black-box test | `validate` reports them. |
| The read-only property of a sub-workflow was lost through a transform | Review, black-box test | Read-only is the default of a `workflow` step. |
| A sub-workflow was checked against the default limits | Review | It is checked against the limits of the run. |
| An inner loop without `state` read the outer `$state` as empty | Review | The outer state stays in scope. |
| `$round` outside a loop, a default of the wrong type, a timeout of 0 passed `validate` | Black-box test, review | `validate` reports them. |
| A prompt could not be an array of lines; an empty spread with `minOk` printed `undefined`; a failed result had no `output` key | Audit agent | Changed as described above. |

Open in the prototype, required by this concept:

- `workflow stop` and `status` identify the engine by process ID alone.
- When the journal bound is hit, the event log lacks `limit_reached` and `run_finished`. A write error after the journal was opened is not reported.
- An abort does not fail evaluations that are waiting; they end within their own bound.
- A step that continues itself in a sub-workflow inside an outer loop passes the check and opens a new conversation each round.
- `$inputs.x` for an undeclared input is not checked in a sub-workflow.
- `totals.dispatches` counts a dispatch that the limit refused, and counts stub replies.
- A step timeout is a step error, not `limit_reached`. The concept keeps this: a timeout fails one step, and in a spread one element.
- `stop` on a finished run reports `stopping: true`.
- `--help` prints the usage text, not a JSON document. The concept exempts `--help`.
- A child dispatch that ignores SIGINT is waited for without a deadline. The engine should send SIGKILL after 10 s.

Wishes from the authoring agents, ranked by how often they came up:

1. **Try an expression without a run**: `taube workflow eval EXPRESSION --values FILE`. Both agents built a transform-only workflow for this. Phase 2.
2. **A bound per spread** (`maxItems` on the step) that `validate` uses for the dispatch bound. With the global `maxSpread` the bound of the audit workflow was 384 against a real maximum of 24, so the warning could not be cleared. Phase 2.
3. **Stub replies per element and per round**: an array, or an expression over `$item` and `$round`. One reply for every element cannot test a join by ID. Phase 2.
4. **Better messages**: name the function that a step ID collides with, name the placeholder in which an expression failed, say "defined later" for a forward reference. Phase 1.
5. **A step that reads the environment without an agent**: listing four files cost a 15 s dispatch. See open question 1.
6. **Schema keywords `description` and `pattern`**. `description` is accepted and passed to the agent; `pattern` stays out, because a regular expression is unbounded work.

## Open questions

1. **A shell step.** A command through an agent costs 6 to 10 s and one dispatch. A guarded `sh` step (an allowlist per project, no interpolation into the command line) would be faster and deterministic, and it breaks the rule that the engine runs nothing. Proposal: measure in phase 2 how many dispatches of real workflows are plain commands, then decide.
2. **Spread over a block.** The audit workflow wanted "for each group: check, then verify" as one parallel unit. Today that needs a chunking transform and a second spread. A `spread` on a `steps` block would express it directly; it needs rules for `continue` inside the block and for the value shape.
3. **Parallel steps.** With the reference check, the engine knows which steps depend on which. Independent steps could run in parallel without `spread`. This changes "run in the order written" and makes logs harder to read.
4. **History of a loop.** The audit agent carried its verdict history by hand. A `rounds` array in the loop value would remove that, at the cost of memory. Decide from the phase 2 measurement.
5. **Other targets.** All measurements are from Claude. Schema compliance and follow-up behaviour of Codex and Grok are unknown, and a follow-up needs `session/load` or `session/resume` from the adapter. The defaults for `schemaRetries` are fixed after the phase 2 measurement.
6. **Cost.** Taube records usage per session where the adapter reports it. Whether `totals` should carry tokens, and whether a token budget should be a limit, depends on how reliable those reports are.
7. **Size of the reference.** If the reference passes two pages plus examples, the format is too large and something moves to "later".
