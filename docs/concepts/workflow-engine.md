# Workflow engine

Status: concept, draft 1. Based on the prototype in `src/workflow.ts` on branch `ccr-5a6f61b5-kvdc50` and on three independent evaluations of it.

## Summary

A workflow is a JSON file that chains agent calls. Each agent step is an ordinary Taube dispatch. Between the agent steps, the engine passes typed values, filters and merges them, fans out, joins, branches and loops. The engine itself runs no agent-written code and no shell command.

The main author of a workflow is a coding agent, not a person. An agent that receives a multi-step task writes a workflow for it and starts it without asking. This sets the two hard requirements: an agent must be able to write a correct workflow from a short reference, and a workflow must not be able to do anything that the agent could not do with single dispatches.

## Evidence

The prototype was measured in four ways. The numbers are from this branch on 2026-12-06, with Claude as the only logged-in target.

| Evaluation | Result |
|---|---|
| Two runs against Claude, written by the engine's author | 16 replies with an output schema, all matched on the first attempt. A review and fix loop kept both sessions over three rounds. |
| Authoring comparison | Claude wrote three tasks in JavaScript and in JSONata from a one-page reference. All six passed `plan` on the first attempt and gave the same results pairwise against scripted replies. |
| Complex task by an agent that saw only the reference | An audit of the CLI guide against the code: 11 steps, `plan` passed first time, the first run succeeded. 17 dispatches, 391 s, no retry, no schema correction. The verification loop refuted one claim in round 2 that had passed round 1. |
| Blind review of the diff and blind black-box test (over 330 workflows) | The core held: spread, join, sessions across rounds, limits, parallel runs. One critical security defect, about a dozen engine defects and about thirty gaps in the reference. |

What the evaluations settle:

- **Agents can write the format.** No authoring attempt failed on structure.
- **Output schemas work without constrained decoding.** A prompt suffix and a check are enough for Claude. The correction path is rarely needed, but it must exist.
- **JavaScript expressions cannot stay.** The reviewer ran a shell command as root from a `transform` expression. `node:vm` is not a security boundary. All attempts to leave JSONata failed.
- **JSONata can be checked before the run.** The engine can tell which names an expression reads. With JavaScript, `plan` accepted references to steps that do not exist.
- **Shell through an agent step costs 6 to 10 s per command** and returned correct data.
- **Loop state is the weakest part of the format.** The agent had to guess that a round can read the round before it, and carried its lists by hand.

## Goals

1. An agent writes a correct workflow from one reference page and gets every structural mistake reported before the first dispatch.
2. A workflow has no more power than its author: it dispatches to targets, and nothing else.
3. A run is bounded in dispatches, time, width and memory by limits that the workflow cannot raise above engine maximums.
4. A run can be watched, stopped, diagnosed and continued with the tools Taube already has.
5. A workflow can be stored in a project and reused by name, for example from a skill.

## Non-goals

- A general programming language. Control flow is data; expressions are pure.
- A shell step. Shell commands run inside an agent step under that dispatch's permission mode. See [Open questions](#open-questions).
- A scheduler across machines or a long-running service. A run is one local process.
- Human approval of a workflow before it starts. The limits and the permission mode are the guard.

## Design principles

- **One executing step kind.** Only `agent` does work in the world. Everything else is control flow or a pure expression.
- **Plan before run.** Every check that can be made without a dispatch is made by `plan`, and `run` starts with the same checks.
- **Fail closed.** An unknown key, an unsupported schema keyword, an unknown target or an unknown name is an error, not a silent default.
- **Absent is not null.** A value that does not exist is an error where it is used, not the text `null` in a prompt.
- **A limit that is hit fails the run.** A truncated result never reports success.
- **Reuse Taube.** A step is a session. Stopping, waiting, turn history, permissions and the monitor work on it unchanged.

## The format

```json
{
  "version": 1,
  "inputs": { "issue": "number" },
  "limits": { "maxDispatches": 20 },
  "define": { "open": "function($r) { $r.findings[severity != 'low'] }" },
  "steps": {
    "impl": { "agent": "claude", "prompt": "Implement issue #${inputs.issue}." },
    "rounds": {
      "repeat": { "max": 3, "until": "$count($open(review)) = 0" },
      "steps": {
        "review": {
          "agent": "codex",
          "continue": "review",
          "prompt": "Review the branch. Round ${round}.",
          "output": {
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
          "when": "$count($open(review)) > 0",
          "agent": "claude",
          "continue": "impl",
          "prompt": "Fix these findings: ${$json($open(review))}"
        }
      }
    }
  },
  "output": "{ 'rounds': rounds.count, 'approved': rounds.done, 'open': $open(rounds.last.review) }"
}
```

### Top level

| Key | Meaning |
|---|---|
| `version` | Format version. Required. The engine rejects a version it does not know. |
| `inputs` | Declared inputs with a type: `string`, `number`, `boolean` or `json`. Every declared input is required unless it has a default: `{ "type": "number", "default": 3 }`. |
| `limits` | Limits for this run. Each has a default and an engine maximum. See [Limits](#limits). |
| `define` | Named JSONata functions, bound as `$name` in every expression of the workflow. |
| `steps` | The steps, run in the order written. |
| `output` | Expression for the run's result. Default: an object with the value of every top-level step that ran. |

### Steps

A step has exactly one of `agent`, `transform`, `repeat` or `workflow`. Every step may have `when`.

| Kind | Fields | Value |
|---|---|---|
| `agent` | `agent`, `prompt`, `output`, `continue`, `spread`, `model`, `effort`, `timeout` | The reply text, or the parsed JSON value when `output` is set. |
| `transform` | `transform` | The value of the expression. |
| `repeat` | `repeat: { max, until, state }`, `steps` | `{ count, done, last, state }`. |
| `workflow` | `workflow` | The sub-workflow's `output`. |

**Step IDs** are identifiers (`[A-Za-z_][A-Za-z0-9_]*`), unique in the whole file including nested steps, and not one of `inputs`, `item`, `index`, `round`, `prev`, `state`. `plan` rejects a JSON object with a duplicate key.

**`when`** skips the step when the expression is false. A skipped step has no value. See [Absent values](#absent-values).

### Expressions

Expressions are JSONata, the only expression language. An expression reads `inputs` and the values of steps that ran before it. It cannot read files, the environment or the clock, and it cannot change a value.

- An expression may be written as an array of strings. The engine joins them with newlines. This keeps long expressions readable in JSON.
- `define` holds helper functions that several expressions share.
- The engine adds a small set of functions that the evaluations showed to be missing:

| Function | Result |
|---|---|
| `$json(value)` | JSON text of any value, including a string with its quotes. |
| `$chunk(array, size)` | The array split into arrays of at most `size` elements. |
| `$indexBy(array, key)` | An object that maps each element's `key` value to the element. |

- An expression that yields a sequence is always handed on as an array where an array is expected (`spread`), also with one element or none. This removes JSONata's collapse of a one-element result to a scalar.
- Each evaluation runs in a worker thread with a time limit of 1 s and a memory limit. When the limit is hit, the engine stops the thread and the step fails.

**Truthiness** in `when` and `until` follows JSONata's `$boolean`: `false`, `null`, `0`, `""`, an empty array and an empty object are false.

### Prompts

In a prompt, `${expression}` inserts a string as it is and any other value as JSON. `$${` writes a literal `${`. The scanner knows JSONata string literals, so a brace inside a quoted string does not end the placeholder. A placeholder whose value is absent fails the step.

A prompt that renders to an empty text fails the step before any dispatch.

### Absent values

A value is absent when its step was skipped by `when`, when it sits in a loop round that has not run, or when a path does not exist in a value.

- `plan` rejects an expression that reads a name which no earlier step or input provides, and a path `inputs.x` for an undeclared input.
- At run time, an absent value in a prompt placeholder, in `spread` or as a step's own `transform` result fails the step with the name of the missing value.
- An expression can test for absence with `$exists(step)` and supply a fallback. This is the only way to use a step that may have been skipped.
- `null` is an ordinary JSON value and is never produced by the engine for something missing.

### Output schemas

`output` is a JSON Schema in a fixed subset: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties` (boolean or schema), `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`. `plan` rejects every other keyword and every unknown `type` name. The subset is small on purpose: an agent must be able to predict what is enforced.

For a step with `output`, the engine appends an instruction and the schema to the prompt, takes the **last complete JSON value** in the reply and checks it. The scan is string-aware and works from the end of the reply, so a quoted example earlier in the reply is never chosen and a brace in prose does no harm.

When no value is found or the value does not match, the engine sends the list of faults as a follow-up into the same session, up to `limits.schemaRetries` times. Each correction counts as a dispatch.

### Sessions

By default an agent step opens a fresh session. `"continue": STEP_ID` sends the prompt as a follow-up into the conversation of that step:

- `"continue": "impl"` on another step follows up the latest turn of step `impl`. Both steps must name the same target.
- A step that names **itself** keeps its own conversation across loop rounds. In the first round it opens a session.

`continue` cannot name a step with `spread`, a step in a different sub-workflow, or a step that may be skipped unless the continuing step has a `when` that guards it. A step with `spread` cannot have `continue`.

The journal records, per step, the conversation ID and the Taube session ID of every dispatch.

### Spread and join

`"spread": EXPRESSION` on an agent step runs it once per element, in parallel up to `limits.concurrency`. `item` and `index` are in scope of the step's prompt and of its `when`, which is then evaluated per element.

The value of a spread step is an object:

```json
{
  "values": [ { "findings": [] }, { "findings": [] } ],
  "errors": [ { "index": 2, "item": "src/c.ts", "error": "adapter crashed" } ]
}
```

`values` holds the results of the elements that succeeded, in input order. A join is a `transform` over `reviews.values`, and needs no check for failed elements.

- A failed dispatch, a failed schema check and an expression error in one element all end in `errors`. Other elements keep running.
- `"minOk"` sets how many elements must succeed. The default is 1. Below it, the step fails. A spread over an empty array succeeds with empty `values`.
- A limit that is hit inside a spread fails the run. See [Failure](#failure).

Only agent steps can be spread in version 1. See [Open questions](#open-questions).

### Loops

```json
"verify": {
  "repeat": {
    "max": 3,
    "state": {
      "init": "{ 'open': claims, 'refuted': [] }",
      "next": "{ 'open': state.open[id in refute.values.confirmed], 'refuted': $append(state.refuted, state.open[id in refute.values.refuted]) }"
    },
    "until": "$count(state.open) = 0 or $count(state.open) = $count(prev.state.open)"
  },
  "steps": { "refute": { "...": "..." } }
}
```

A round runs the inner steps in order, then evaluates `state.next`, then `until`.

| Name | In scope | Meaning |
|---|---|---|
| `round` | Inner steps, `next`, `until` | The number of the current round, from 1. A nested loop has its own `round`; the outer one is restored when the inner loop ends. |
| `state` | Inner steps, `next`, `until` | The loop state. `init` sets it before round 1; `next` replaces it at the end of each round. In `until` it is the new state. |
| `prev` | Inner steps, `next`, `until` | The round before: `prev.STEP` for each inner step and `prev.state`. Absent in round 1. |
| Inner step IDs | Later inner steps, `next`, `until` | Values of the current round only. |

The loop ends when `until` is true (`done: true`) or after `max` rounds (`done: false`). Reaching `max` is not a failure: the workflow decides what an unfinished loop means. `max` is at most `limits.maxRounds`.

The value of the loop is `{ count, done, last, state }`, where `last` holds the inner step values of the final round. `state` is optional; without it the loop has no `state` name. Inner step values are not visible after the loop except through `last`.

### Sub-workflows

`"workflow": EXPRESSION` runs a workflow that an earlier step produced, typically a planning agent with an `output` schema.

- The expression must yield a workflow object. The engine checks it with the full `plan` checks before its first dispatch.
- The sub-workflow reads the values of the outer workflow, read-only, including `inputs`. It cannot declare `inputs`, `limits` or `version`; `plan` rejects them there.
- It shares the outer run's limits and counters. A planner cannot raise the budget.
- Its step IDs live in their own namespace. `continue` cannot cross the boundary.
- Its value is its `output`, or the object of its top-level step values.
- Sub-workflows nest at most two levels.

Parallelism inside a sub-workflow comes from `spread`, as everywhere.

## Execution

### Dispatch

Every agent step is a child `taube dispatch` under one dispatcher per run, `wf-RUNID`. The request ID of a dispatch is a run-wide counter (`d0001`, `d0002`); the journal maps it to the step path. The engine never derives an ID from a step path.

- `model`, `effort` and the working directory are passed to a new session. A follow-up keeps the target and directory of its conversation.
- The permission mode is the mode of the `workflow run` call and applies to every step. A workflow cannot name a permission mode.
- `plan` and `run` check every `agent` name against the targets that Taube knows locally. `run` never installs an adapter; a target that is not installed fails with the install command.

### Failure

| Event | Effect |
|---|---|
| A step fails | The run fails. No later step runs. The result has `error` with the step path. |
| A spread element fails | The element goes to `errors`. The step fails below `minOk`. |
| A dispatch fails for a transient reason (adapter crash, transport error, timeout of the adapter start) | The engine starts a fresh attempt, up to `limits.retries` times. A follow-up is retried only when Taube reports that the prompt was not delivered. |
| A dispatch fails for a permanent reason (unknown model, authentication, permission required or rejected, empty prompt, caller error) | No retry. |
| A limit is hit | The run fails with `limit_reached` and the name of the limit, also inside a spread and inside a loop. Running dispatches are stopped. |
| A step exceeds its `timeout` | The engine stops the dispatch with `taube sessions stop`. The step fails. |

A step that succeeded after a retry has no `error` in its record. Earlier attempts are listed as `attempts`.

### Limits

| Limit | Default | Maximum | Bounds |
|---|---|---|---|
| `maxDispatches` | 50 | 200 | Every dispatch: first attempts, retries, schema corrections. |
| `concurrency` | 4 | 8 | Dispatches in flight. At least 1. |
| `maxSpread` | 20 | 50 | Elements of one spread. At least 1. |
| `maxRounds` | 5 | 20 | `max` of any loop. |
| `retries` | 1 | 3 | Fresh attempts per step after a transient failure. |
| `schemaRetries` | 2 | 5 | Corrections per step. |
| `stepTimeout` | 30 min | 2 h | One dispatch. |
| `runTimeout` | 2 h | 8 h | The whole run. |

Fixed bounds that a workflow cannot set: 200 steps per file, two levels of sub-workflows, 1 MB per step value, 1 s per expression. `plan` rejects a limit above its maximum and an unknown limit name.

The maximums are engine constants. A person can change them in Taube's configuration, never a workflow.

### Run lifecycle

```
planned -> running -> completed
                   -> failed
                   -> interrupted
```

- The engine writes the journal with status `running` before the first step.
- On SIGINT, SIGTERM or SIGHUP the engine stops every running dispatch, marks the run `interrupted`, prints the result and exits 130.
- A run whose process was killed keeps the status `running` in its journal. `workflow status` detects this from the recorded process, as `taube sessions` does for a session, and reports `interrupted`.

### Journal

Each run has a directory `workflows/RUNID/` under the Taube home, mode 0700, with files mode 0600:

- `run.json`: the workflow, the inputs, the status, the process owner and the totals. Replaced atomically.
- `events.jsonl`: one line per event, appended. Events are `step_started`, `dispatch_started`, `dispatch_finished`, `schema_retry`, `step_finished`, `limit_reached`, `run_finished`. A dispatch event holds the rendered prompt, the raw reply, the Taube session ID, the conversation ID, the reported model, the attempt and the duration.

An append-only log removes the rewrite of the whole journal after every step, which made the prototype's run time grow with the square of the step count. It is also the base for resume and for a live view.

### Result and progress

`workflow run` prints exactly one JSON document on stdout in every case, also for an invalid file, a usage error and an interrupted run:

```json
{
  "runId": "wf-…",
  "status": "completed",
  "output": {},
  "error": null,
  "totals": { "dispatches": 17, "retries": 0, "schemaRetries": 0, "ms": 391000 },
  "steps": [ { "path": "inventory", "status": "completed", "dispatches": 1, "ms": 203000 } ],
  "journal": "/…/workflows/wf-…"
}
```

Step values are not in the result; they are in the journal and in `workflow status RUN --values`. The step list is in workflow order, with loop rounds and spread elements nested, not in completion order.

On stderr the engine prints one line when a step starts and when it ends, and a heartbeat with the elapsed time for a dispatch that runs longer than 30 s.

Exit codes: 0 completed, 1 failed, 2 invalid workflow or usage, 130 interrupted.

## Commands

| Command | Purpose | Phase |
|---|---|---|
| `taube workflow plan (FILE \| NAME \| -)` | Check a workflow. Print its steps, targets, limits and the upper bound of dispatches, or the list of problems with paths. | 1 |
| `taube workflow run (FILE \| NAME \| -) [--input NAME=VALUE ...] [--cwd DIR] [--permission-mode MODE]` | Run a workflow. | 1 |
| `taube workflow run ... --stub [FILE]` | Run without dispatches. An agent step returns a value built from its schema, or the value that the stub file names for its step ID and round. | 1 |
| `taube workflow status [RUN] [--values]` | Show one run from its journal, or list runs. | 1 |
| `taube workflow stop RUN` | Stop a run and its dispatches. | 1 |
| `taube workflow resume RUN` | Continue an interrupted or failed run. | 3 |
| `taube workflow retry RUN STEP` | Run one failed step or spread element again and continue from there. | 3 |
| `taube workflow permissions RUN` | List pending permission requests of all steps of a run. | 3 |

### Stub runs

A stub run is how an agent tests loop, filter and branch logic before it spends a dispatch. Without a file, every agent step returns the smallest value that matches its schema, or a fixed text. With a file, the author gives replies per step:

```json
{ "review": [ { "findings": [ { "file": "a.ts", "severity": "high", "text": "x" } ] }, { "findings": [] } ] }
```

The list is used round by round; the last entry repeats. A stub run uses the same limits and writes a journal marked `stub`.

### Named workflows

`taube workflow run NAME` looks for `NAME.json` in `.taube/workflows/` of the project root, then in the workflows that installed Taube plugins ship. A project skill can then be one sentence: start workflow `review-fix` for the issue. The workflow skills of issue #137 can ship as a short skill plus a workflow file.

### Resume and retry

The event log holds every finished step with its value. `resume` replays it: a finished step keeps its value, the first unfinished step runs again. An interrupted agent step is continued in its conversation with `taube sessions continue` instead of starting over. `resume` refuses when the workflow file or the inputs differ from the journal.

`retry RUN STEP` is the call that the dispatching agent makes after a spread reported errors: it runs the named elements again and recomputes the steps after them.

### Permissions

With `--permission-mode caller`, the agent that started the run answers the permission requests of every step. `workflow permissions RUN` collects the pending requests of all sessions of the run's dispatcher, so the caller polls one command, and answers with the existing `taube sessions permission`.

### Visibility

A run is a dispatcher, and its steps are its sessions. `taube sessions --dispatcher wf-RUNID`, `sessions watch` and Taube Monitor show them without a format change. Each session record gets one added field, `workflow: { runId, step }`, so a view can group and label steps. The field is additive; the session watch and turn streams stay compatible.

## Security model

| Threat | Guard |
|---|---|
| A workflow runs code on the host | No JavaScript. JSONata has no access to the host. No shell step. |
| A workflow raises its own budget | Engine maximums on every limit. A sub-workflow shares the outer counters and cannot declare limits. |
| An expression hangs or exhausts memory | Worker thread with time and memory limits per evaluation. 1 MB per step value. |
| A workflow widens permissions | The permission mode comes from the `run` call only. |
| A workflow starts an unknown or uninstalled target | Target names are checked against local targets. `run` installs nothing. |
| A prompt injection in step output steers a later step | Not solved by the engine. A value from one agent is text in the next prompt, as in any hand-written chain. Typed outputs narrow what flows on. The reference tells authors to pass fields, not whole replies. |
| Another local user reads prompts and replies | Journal directory 0700, files 0600. |
| An interrupted run leaves agents working | Signal handling stops the dispatches. `workflow stop` and the owner check cover a killed engine. |
| A workflow file from an untrusted source | A workflow from a plugin or a project is as trusted as a skill from the same place. A workflow that an agent wrote is as trusted as that agent. |

The engine is not a sandbox for the agents it starts. What an agent step may do is decided by the target and the permission mode, as for any dispatch.

## Teaching agents the format

- A reference page in `plugins/taube/skills/taube-docs/references/workflow.md`, linked from `docs/`. It states every rule in this concept that an author can run into, including the schema subset, the scopes in a loop and the result format. The blind test found about thirty statements that the one-page prototype reference left open or got wrong; each becomes a sentence or an example there.
- A skill `taube-workflow` that says when to write a workflow (several dependent steps, a fan-out, a review loop), and the order of work: write, `plan`, `run --stub`, `run`.
- Problem messages are written for an agent: path, rule, and what to write instead. A message names one rule only.

## Phases

| Phase | Content | Done when |
|---|---|---|
| 1. Safe core | JSONata only, worker evaluation, limits with maximums, schema subset, last-value extraction, absent values, spread value object, counter request IDs, lifecycle and signals, journal directory and event log, compact result, `plan` with target and reference checks, `--stub`, `status`, `stop` | The blind test's defect list is closed, each with a test. A second blind test finds no defect of the same classes. |
| 2. Authoring | Loop `state` and `prev`, `define`, helper functions, expression arrays, named workflows, reference page, `taube-workflow` skill | An agent with only the reference solves the audit task and one loop task with state, each within two runs. |
| 3. Operations | `resume`, `retry`, `permissions`, `workflow` field in session records, monitor grouping | A killed run resumes without repeating finished dispatches. |
| Later | Spread over a block of steps, parallel scheduling of independent steps, a guarded shell step | Decided by measurements from phases 1 to 3. |

Phase 1 replaces the prototype's `src/workflow.ts`. The prototype is a throwaway; its tests are the starting point for the phase 1 tests.

## Decisions and rejected alternatives

| Decision | Alternative | Why not |
|---|---|---|
| Declarative JSON graph | A script, as in Claude's Workflow tool | A script cannot be checked or bounded before it runs, and its author here is an agent that may have read hostile text. |
| JSONata only | JavaScript in `node:vm` | Escaped in the review. A real isolate is a heavy dependency for a prototype's convenience. |
| JSONata only | Both languages | Two semantics for truthiness, absence and strings. The author's reference doubles. |
| Explicit `state`, `prev` | Inner values persist into the next round | Worked by accident in the prototype and had to be guessed. It also blocks the reference check. |
| Spread value `{ values, errors }` | An array with `{ error }` markers | Every consumer needed a check for the marker. A limit error looked like a result. |
| `continue: STEP_ID` | `session: "keep"` | A magic word collides with a step named `keep`. Naming the own ID needs no keyword. |
| Small schema subset, rejected otherwise | A full JSON Schema validator | A dependency, and agents cannot predict a large surface. Silent ignoring was a defect. |
| Run fails on a limit | Error markers and success | A caller that reads only the status must not see a truncated fan-out as complete. |
| Event log | One JSON file rewritten per step | Quadratic cost, no crash safety, no base for resume. |

## Open questions

1. **A shell step.** A command through an agent costs 6 to 10 s and one dispatch. A workflow with many small commands pays for it. A guarded `sh` step (an allowlist per project, no interpolation into the command line) would be faster and deterministic, and it breaks the rule that the engine runs nothing. Proposal: measure in phase 2 how many dispatches of real workflows are plain commands, then decide.
2. **Spread over a block.** The audit workflow wanted "for each group: check, then verify" as one parallel unit. Today that needs a chunking transform and a second spread. A `spread` on a `steps` block would express it directly; it needs rules for `continue` inside the block and for the value shape.
3. **Parallel steps.** With JSONata, the engine knows which steps depend on which. Independent steps could run in parallel without `spread`. This changes "run in the order written" and makes logs harder to read.
4. **Codex and Grok.** All measurements are from Claude. Schema compliance and follow-up behaviour of the other targets are unknown. Phase 1 needs the same measurement for each target before the defaults for `schemaRetries` are fixed.
5. **Cost.** Taube records usage per session where the adapter reports it. Whether `totals` should carry tokens, and whether a token budget should be a limit, depends on how reliable those reports are.
6. **Size of the reference.** The reference must stay short enough that an agent reads all of it. If it passes about two pages, the format is too large.
