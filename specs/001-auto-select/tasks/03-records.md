# Task 03: Record store and taube records

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** medium — persistence and prune order
**Implement tier:** sol · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-sol` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-astra` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.

## Goal

A record store exists, `taube records` lists records, and `sessions prune` removes them.

**Current state:** Sessions are JSON files in `<home>/sessions`; scope flags live in `sessionScope` (`src/session-cli.ts`). Prune deletes journal then session file inside `withPruneLock`, using synchronous operations with a changed cwd (`src/sessions-prune.ts`). `node:sqlite` is used in `src/session-resume.ts`; tests run the CLI under Node. Task 02 added types under `src/auto/`.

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

- B28. Records live in one SQLite file in the Taube home, keyed by the Taube session ID. A record stores the dispatcher, the profile as returned, the effective difficulty, every rung with its eligibility and reasons, the chosen rung and strategy, the version of the selection rule, the profile adapter's type, the model ID the provider returned (or the configured one when it returned none), the number of profile requests and their total duration, the outcome, and the measures. It stores neither the brief nor the response. The acceptance criteria are derived from the brief and can repeat parts of it.
- B29. `taube records` prints `{"records": [...]}` with every record in the selected scope in any outcome, ordered by creation time, newest first. It takes `--dispatcher ID`, `--mine` and `--all` with the meaning they have for `sessions`.
- B30. `sessions prune --apply` deletes the record of a session before it deletes the session's files. A session without a record counts as deleted. If the record cannot be deleted, that session is skipped and reported, and its files stay. If a file deletion fails after the record is gone, a later prune removes the remaining files.

## Blocking bar (spec amendment A2, user 2026-12-02)

A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `src/cli.ts`, `docs/cli.md` | help and documentation style |
| `src/sessions.ts`, `src/session-cli.ts`, `src/sessions-prune.ts`, `src/session-resume.ts` | scope, prune, sqlite use |
| `src/auto/` | profile, rung and eligibility types |
| `test/sessions-prune.test.ts`, `test/sessions-cli.test.ts` | test pattern |

## Files this task may change

- `src/auto/records.ts` (new), `src/cli.ts`, `src/session-cli.ts`, `src/sessions-prune.ts`
- `test/sessions-prune.test.ts`, new tests `test/auto-records*.test.ts`
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [ ] C1: `records.sqlite` in the Taube home stores, keyed by session ID, every field of B28 and no brief or response; there are functions to insert with outcome `selected`, to finalise with outcome and measures (an open JSON field filled by task 05), concurrent writers are safe through a busy timeout — verified by a new test under `bun test`.
- [ ] C2: `taube records` prints `{"records": [...]}`, newest first, all outcomes, with `--dispatcher`, `--mine`, `--all` as for `sessions`; a missing database gives an empty list and is not created; a record whose session is terminal and was never finalised shows `unknown` — verified by a new test under `bun test`.
- [ ] C3: `sessions prune --apply` deletes the record before the session files; on a failed record delete the session is skipped, reported and its files stay; a session without a record counts as deleted; a later prune removes files left behind — verified by a new test under `bun test`.
- [ ] C4: Preview never touches the database; prune never creates it; it is opened by absolute path outside the changed-cwd callbacks — verified by a new test under `bun test`.
- [ ] C5: `taube --help` and `docs/cli.md` describe `records` and mark it and the database experimental; `bun run check`, `bun run build`, `bun test` pass.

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
- **Message:** `feat: auto-select task 03: record store and taube records`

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
