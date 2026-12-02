# Task 05: Measures

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** high — event semantics across three adapters
**Implement tier:** astra · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-astra` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-sol` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.

## Goal

Records carry per-turn measures, and token and cost values only where a recorded capture backs the mapping.

**Current state:** The turn journal calls `start`, `setStopReason`, `end`, `close` mark turns (`src/turn-journal.ts`, `src/direct-acp.ts`). `usage_update`, `PromptResponse.usage` and tool calls are not stored. Real captures lie in `specs/001-auto-select/evidence/usage-{claude,codex,grok}.json`: Claude `result.usage` is per turn and `usage_update.cost` (USD) is cumulative for the session (0.097 then 0.218); Codex `result.usage` is the last request, no cost; Grok has no `result.usage`, tokens and `costUsdTicks` sit in `result._meta`, and the unit of a tick is not verified. Task 04 added the observer in the dispatch path.

## Execution decisions

None for this task. New unexpected decisions: decide within the scope below and report each with reason and impact.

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

- B23. A turn runs from sending one `session/prompt` to its response, or, when no response arrives, to the terminal failure of the task session. Such a turn has a `null` stop reason and keeps every measure observed until then. Turns added to the same task session by `sessions send` or `sessions compact` are further turns of the same record. For each turn Taube stores the duration and the stop reason.
- B24. Tool calls are counted once per distinct tool-call ID within a turn, by the kind of the first event with that ID. Later updates add no count.
- B25. Change measures come from the `diff` items of tool calls whose final status is completed. Per turn Taube stores the number of distinct paths, and the lines added and removed, summed over the calls. Two edits of the same file both count. The source is `tool_diffs`. Taube does not read or write the Git repository. A turn with no diff item has zero changes. A record whose task session never sent a prompt has `null`.
- B26. Token counts and cost are stored only through a per-adapter mapping that is backed by a recorded ACP event fixture in the test suite. Each stored value carries its source field and a scope: `turn`, `session_cumulative` or `last_request`. A value without a fixture-backed mapping, or one the adapter did not send, is `null`. Codex token counts have the scope `last_request`.
- B34. `docs/cli.md` describes `auto` with the table of B1, the configuration, the inventory option and `records`. It states that with `auto` the brief is sent to the provider of the profile adapter whatever way it was supplied, that the record keeps acceptance criteria derived from the brief, and that the existing turn journal keeps the full prompt as before.
- B35. The automatic selection is an experimental feature. This covers `auto` as target and as flag value, `surfaces --efforts`, `taube records`, the `auto` configuration, the `auto` object in results and session records, and the record database.
- B36. `taube --help` and `docs/cli.md` mark each of these as experimental and state that they can change incompatibly or be removed in any release, without a migration of configuration or records.

## Blocking bar (spec amendment A2, user 2026-12-02)

A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `src/cli.ts`, `docs/cli.md` | help and documentation style |
| `src/direct-acp.ts`, `src/turn-journal.ts`, `src/auto/` | events and records |
| `specs/001-auto-select/evidence/usage-*.json` | basis for fixtures |
| `fixtures/agent.ts`, `test/turn-journal-dispatch.test.ts` | test pattern |

## Files this task may change

- `src/auto/measures.ts` (new), `src/auto/*`, `src/direct-acp.ts`, `src/turn-journal.ts`
- `fixtures/` (including usage fixtures), `test/` (new `test/auto-measures*.test.ts`)
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [ ] C1: B23: each turn, including `send` and `compact` turns, stores duration and stop reason with the same boundaries as the turn journal; a turn without response ends at the terminal failure with `null` stop reason and keeps its measures — verified by a new test under `bun test`.
- [ ] C2: B24, B25: tool calls counted once per ID per turn by first kind; changes from `diff` items of completed calls, distinct paths and added/removed lines by a Myers line diff, source `tool_diffs`, zero without diffs, `null` when no prompt was sent; no entry is dropped for long turns; Git is not read — verified by a new test under `bun test`.
- [ ] C3: B26: token and cost values only through per-adapter mappings, each tested against a fixture derived from the capture, with source field and scope (`turn`, `session_cumulative`, `last_request`); missing or unmapped is `null`; a value whose unit is not verified is stored under its own source name without conversion to a currency, or as `null` — verified by a new test under `bun test`.
- [ ] C4: B34–B36 are complete in `docs/cli.md` and `--help`; a failed measure write leaves output and exit code unchanged; `bun run check`, `bun run build`, `bun test` pass.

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
- **Message:** `feat: auto-select task 05: measures`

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
