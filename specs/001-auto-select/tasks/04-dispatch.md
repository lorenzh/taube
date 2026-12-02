# Task 04: dispatch auto

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** high — failure ordering, detach, public contract
**Implement tier:** astra · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-astra` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-sol` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.

## Goal

`taube dispatch auto` and `--model auto` / `--effort auto` work in foreground and detach mode with records and outcomes.

**Current state:** `dispatch` needs a positional target (`src/cli.ts`). `runDirectAcp` reads the prompt, registers the session, calls `onRegistered`, then `runAdapter` (`src/direct-acp.ts`). Detach forks a worker and prints a receipt after registration (`src/detach.ts`). `verifySelection` runs before each prompt and tolerates a missing confirmation (`src/direct-session.ts`). The auth error -32000 is turned into a plain Error at the end of `runAdapter`. Tasks 01–03 added inventory, configuration, profile, selection and records under `src/auto/`.

## Execution decisions

D1 (2026-12-02): outcomes B22 does not name, before the prompt was sent: a signal gives the session's terminal status `interrupted`; a permission request gives that status with `permission_required`; a protocol mismatch, a non-zero adapter exit and any other failure that is neither B20 nor a mode failure give `not_started`. New unexpected decisions: decide within the scope below and report each with reason and impact.

# Context packet

## Rules in force

| § | Rule, verbatim |
|---|---|
| AGENTS.md | Write TypeScript. Use Bun to install dependencies, build and run tests. |
| AGENTS.md | Run `bun run check` for Biome and TypeScript checks. |
| AGENTS.md | Use the native plugin format for each host. Use the pinned ACP SDK for dispatch. Each invocation starts an adapter and opens a fresh session. |
| Approved plan | New code lives in `src/auto/`; modules are imported dynamically, so a dispatch without `auto` loads none of them. No new dependency. A dispatch without `auto` behaves and prints as before. |
| Spec, experimental | Everything this feature adds is marked experimental in `taube --help` and `docs/cli.md`: it can change incompatibly or be removed in any release, without a migration of configuration or records. |
| User | Commit messages and PR texts carry no AI attribution lines and no co-author trailers. |
| Repository | Do not change the version in `package.json` or plugin manifests; a workflow does that. Do not edit `specs/` except as named below. |

## Behaviour to deliver (copied from the approved spec; (P) marks approved proposals)

- B1 (P). Auto is active when the target is `auto`, or `--model` is `auto`, or `--effort` is `auto`. The combinations:

  | Target | `--model` | `--effort` | Result |
  |---|---|---|---|
  | `auto` | omitted or `auto` | omitted or `auto` | Any rung. |
  | `auto` | fixed | omitted or `auto` | Rungs with that model. |
  | `auto` | omitted or `auto` | fixed | Rungs with that effort. |
  | `auto` | fixed | fixed | Rungs with that model and effort. |
  | fixed | `auto` | omitted or `auto` | Rungs of that target. |
  | fixed | `auto` | fixed | Rungs of that target with that effort. |
  | fixed | fixed | `auto` | Rungs of that target with that model. |
  | fixed | omitted | `auto` | Usage error: `--effort auto needs --model`. |
  | fixed | omitted or fixed | omitted or fixed | Not auto. Behaves as today (B3). |

- B2. `auto` is reserved as target, as model value and as effort value. A model or effort that an adapter advertises under the literal ID `auto` cannot be requested by that ID.
- B3. A dispatch that is not auto behaves as at `e619c61`: it reads no auto configuration, makes no model call outside the session, writes no record, changes no environment, and its output is unchanged. The same holds for `sessions resume` and `sessions continue`.
- B4. `--accept-edits` with a fixed target other than `claude` fails as today. With target `auto` it keeps only `claude` rungs.
- B5. An auto dispatch runs these steps in order: read the prompt; validate the configuration (B9); check a `--request-id` for a duplicate; load or refresh the inventory (B8); apply the eligibility rules that need no profile (B15, first three); call the profile (B11); apply the remaining eligibility rule; select (B17); register the task session; write the record (B27); dispatch.
- B6. If a step before "register the task session" fails, or the registration itself fails (for example on a request ID that another caller claimed in the meantime), Taube prints one message on stderr that names the step, prints nothing on stdout in text, JSON and detach mode, prints no receipt, creates no session record and no record, and exits 1. The brief is sent to the profile provider only if every earlier step passed.
- B7 (P). `--detach` prints its receipt after the task session is registered, as today. The receipt therefore follows the selection. A failure after the receipt (B20, B27) is visible in the session record, which `sessions wait` returns, and in the record.
- B20. Taube dispatches the chosen target, model and effort through the existing path. Before the prompt is sent, the adapter must confirm the rung's model, and the rung's effort when it is not `null`. Taube fails the dispatch when the model or effort is not advertised, when setting it fails, when the confirmation differs, or when a confirmation is missing; for a missing one the message is `The adapter did not confirm --model ID.` or `The adapter did not confirm --effort LEVEL.` Taube does not try another rung. The session record then carries `failure.code` `auto_rejected` and a `failure.reason`: `model_not_advertised`, `effort_not_advertised`, `set_failed`, `confirmation_mismatch` or `confirmation_missing`. `sessions wait` returns both.
- B21. `dispatch --output json`, the detach receipt and the session record carry an `auto` object: `recordId`, `rung`, `target`, `model`, `effort`, `strategy` and `cell` with `kind` and the effective `difficulty`.
- B22. The record's outcome follows the stage at which the dispatch ended:
  - Before the prompt was sent: `not_started` when the adapter could not be started or any request to it failed because authentication is required; `rejected` for every other failure of B20 and for the mode failures `mode_unavailable` and `mode_unconfirmed` of `--accept-edits`.
  - After the prompt was sent: the terminal status of the task session with its failure code, whatever the cause, authentication errors included.
  - A record whose task session is terminal while the record was never finalised shows the outcome `unknown`.
- B27. Taube writes the record with the outcome `selected` after the task session is registered and before the adapter starts. If that write fails, Taube starts no adapter, sends no prompt, ends the task session as `failed` with `failure.code` `auto_record_failed`, and exits 1. Measures and the final outcome are written when the task session reaches a terminal status. If that write fails, the dispatch output and exit code are unchanged and the record shows `unknown` (B22); a foreground dispatch also prints one warning on stderr. No measure write makes a network request.
- B33 (P). For an auto dispatch, Taube removes the variable named by `keyEnv` from the environment of every adapter process it starts, probe sessions included. A harness that needs the same variable for its own login cannot be used with that `keyEnv`; the documentation says to use a separate variable.

## Blocking bar (spec amendment A2, user 2026-12-02)

A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `src/cli.ts`, `docs/cli.md` | help and documentation style |
| `src/direct-acp.ts`, `src/direct-session.ts`, `src/detach.ts`, `src/sessions.ts`, `src/permission.ts`, `src/adapter.ts`, `src/prompt.ts` | dispatch path |
| `src/auto/` | modules to wire |
| `test/dispatch-io.test.ts`, `test/detach.test.ts`, `fixtures/agent.ts` | test pattern |

## Files this task may change

- `src/auto/run.ts` (new), other `src/auto/*` where wiring needs it
- `src/cli.ts`, `src/direct-acp.ts`, `src/direct-session.ts`, `src/detach.ts`, `src/sessions.ts`, `src/permission.ts`, `src/adapter.ts`, `src/model-discovery.ts`
- `fixtures/`, `test/` (new `test/auto-dispatch*.test.ts`, additions to existing tests)
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [ ] C1: Every row of the B1 table behaves as stated; B2, B4 hold; a dispatch without auto reads no auto configuration, makes no provider call, writes no record, keeps its environment and output (B3), also `sessions resume` and `continue` — verified by a new test under `bun test`.
- [ ] C2: The step order of B5 holds, including the duplicate `--request-id` check before any probe or provider call; each failure before or at registration prints one stderr line naming the step, nothing on stdout in text, JSON and detach mode, no receipt, no session, no record, exit 1 (B6) — verified by a new test under `bun test`. The prompt is read once (stdin works). A signal during probe or provider call stops the probe adapters.
- [ ] C3: In detach mode the receipt is printed after registration with the chosen target and `auto` object; the worker registers no session once its IPC channel has closed (B7) — verified by a new test under `bun test`.
- [ ] C4: B20: unconfirmed, differing or unadvertised model or effort and set failures fail the dispatch with `failure.code` `auto_rejected` and the stated reason and messages, checked before the first prompt; no other rung is tried; `sessions wait` returns code and reason. B21: JSON output, receipt and session record carry `auto` — verified by a new test under `bun test`.
- [ ] C5: B27 and B22 with D1: the record is written after registration and before adapter resolution; a failed first write starts no adapter and ends the session with `auto_record_failed`; outcomes follow the stage; a failed final write leaves output and exit code unchanged and warns once in foreground. A `RequestError` -32000 still updates the auth cache — verified by a new test under `bun test`.
- [ ] C6: B33: the `keyEnv` variable is absent from every adapter environment of an auto dispatch, probes included, and the key appears in no record, receipt, error or log — verified by a new test under `bun test`.
- [ ] C7: `taube --help` and `docs/cli.md` document `auto` per B34 and mark it experimental; `bun run check`, `bun run build`, `bun test` pass.

## Baseline commands for this surface

**Captured at:** f3c4234 — docs: plan the automatic selection (code equals origin/main plus version 0.1.13)

| Command | Can this task break it? | Baseline result |
|---|---|---|
| `bun run check` | yes | pass, 63 files |
| `bun run build` | yes | pass |
| `bun test` | yes | 184 pass, 3 skip, 0 fail (plus tests added by earlier tasks) |

**Known-red:** None.

## On success

The verifier writes both verdicts, appends one row to `specs/001-auto-select/log.md`, and commits implementation, this record and the row.

- **Commit:** the task's changed paths, this file, `specs/001-auto-select/log.md`
- **Message:** `feat: auto-select task 04: dispatch auto`

## Verify log

| Attempt | Criteria met | Baseline held | Notes |
|---|---|---|---|

**Verifier:** pending
**Verdict:** pending

## Task review

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Rules in force obeyed? | | |
| 2 | Stayed inside the surface? | | |
| 3 | Work finished? | | |
| 4 | Diff legible without author reasoning? | | |

**Verdict:** pending

| Note | Mark | Why |
|---|---|---|
