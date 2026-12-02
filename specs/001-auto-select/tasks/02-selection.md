# Task 02: Configuration, profile and selection

**Origin:** plan
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** medium — new, mostly pure modules
**Implement tier:** sol · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-sol` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-astra` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.

## Goal

Modules under `src/auto/` read the auto configuration, profile a brief through a decision adapter and select a rung. No CLI wiring yet.

**Current state:** No configuration file, provider client or key handling exists. The Taube home comes from `src/home.ts`. Task 01 added `src/auto/inventory.ts`. Authentication state comes from `readAuth` (`src/auth-state.ts`).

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

- B9. The auto configuration is the JSON file `config.json` in the Taube home, with one top-level key `auto`:
  - `auto.ladder`: a non-empty array of rungs ordered from cheapest to most expensive. A rung has `id`, `target` and `model` as non-empty strings and `effort` as a non-empty string or `null`. `target` is `codex`, `claude` or `grok`. `null` means the model has no effort option. Rung IDs are unique.
  - `auto.start`: an object with `easy`, `medium` and `hard`, each the ID of a rung.
  - `auto.adapters.profile`: an object with `type` `openai-compatible`, and `baseUrl`, `model` and `keyEnv` as non-empty strings.
  - Unknown keys are ignored.
  - An unreadable file, invalid JSON, a missing key, a wrong type, a blank string, an unknown target, a duplicate rung ID, a start entry that names no rung, or an unset or empty environment variable named by `keyEnv` fails per B6. The message names the file and the key.
- B10. The order of the ladder is the user's statement of relative cost. Taube ships no price list and derives no order of its own.
- B11. Taube sends the brief, as read from `--prompt`, `--prompt-file` or stdin, to the profile adapter and requires an answer with exactly these fields:
  - `kind`: `change`, `investigate`, `review`, `prose`, `ops`, `other`.
  - `difficulty`: `easy`, `medium`, `hard`.
  - `confidence`: a number from 0 to 1.
  - `failure_cost`: `low`, `medium`, `high`.
  - `failure_reason`: `none`, `security`, `data_integrity`, `business_logic`.
  - `needs`: an object with the booleans `write`, `shell`, `web`.
  - `acceptance_criteria`: an array of zero to eight objects, each with `text` (1 to 200 characters), `required` (boolean) and `checkable_by` (`diff`, `response`, `runtime`).
  - `task_type`: `code.bugfix`, `code.feature`, `code.refactor`, `code.test`, `code.explain`, `investigation`, `review`, `spec`, `planning`, `ops`, `design.ui`, `design.visual`, `design.3d`, `writing`, `research`, `data`, `other`.
- B12. The effective difficulty is the returned difficulty, raised by one level when `confidence` is below 0.5. `hard` stays `hard`.
- B13. The profile takes one request. The answer is the JSON text in `choices[0].message.content`. If that field is missing, empty, a refusal, not valid JSON, or does not match B11, Taube sends one second request. Nothing else is retried. Each request has its own deadline of 20 seconds. A timeout, a transport error, an HTTP status outside 200 to 299, or a second invalid answer fails per B6. The message contains the HTTP status or the error class and never the response body.
- B14. `needs.shell`, `needs.web`, `failure_reason`, `acceptance_criteria` and `task_type` are stored and have no effect on eligibility or selection in this slice.
- B15. Taube drops a rung for each of these reasons, checked in this order. The first three need no profile:
  1. `excluded_by_flag`: a fixed value of B1 or `--accept-edits` (B4) excludes it.
  2. `not_authenticated`: the cached check of `surfaces` says `authenticated: false` with a non-null `checkedAt`. A target that was never checked stays eligible.
  3. `inventory_unavailable`: the probe of the target failed. `effort_unknown`: the effort query for the rung's model failed. `not_advertised`: the model is not in the inventory, or the effort is not in the model's list. A rung with effort `null` needs a model with an empty list.
  4. `write_unavailable`: applies only when the profile has `needs.write` true. Then a `grok` rung is dropped, and a `claude` rung is dropped unless `--accept-edits` was given. A brief that needs no write access drops no rung for this reason.
- B16. When no rung remains after the first three reasons, or after the fourth, Taube fails per B6 and the message lists every rung with all of its reasons.
- B17. With `failure_cost` `high`, Taube chooses the most expensive eligible rung; the strategy is `critical`. Otherwise it chooses the start rung of the effective difficulty; the strategy is `start`. If that rung is not eligible, it chooses the nearest eligible rung above it in the ladder, and if none exists, the most expensive eligible rung; the strategy is `start_substituted`.
- B18. The selection uses no model and no random draw. The same profile, configuration, inventory, authentication state and flags give the same rung.
- B19 (P). Taube never falls back to a rung, a target default or a non-auto dispatch when a step fails.
- B31. The profile call goes through a decision adapter: it receives an instruction, an input text, a JSON schema and a deadline, and returns the parsed answer, the provider's model ID and the duration.
- B32 (P). This slice ships one adapter, `openai-compatible`. It sends `POST {baseUrl}/chat/completions` with a bearer key from the variable named by `keyEnv` and a `response_format` of type `json_schema` with `strict: true`. The key is never written to the configuration, a record, a receipt, an error message or a log.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `src/cli.ts`, `docs/cli.md` | help and documentation style |
| `src/auto/inventory.ts`, `src/targets.ts`, `src/auth-state.ts`, `src/home.ts` | inputs of eligibility |

## Files this task may change

- `src/auto/config.ts`, `src/auto/decision.ts`, `src/auto/profile.ts`, `src/auto/select.ts` (new)
- new tests `test/auto-config*.test.ts`, `test/auto-profile*.test.ts`, `test/auto-select*.test.ts`
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [ ] C1: Every invalid case of B9 fails with a message naming file and key; unknown keys are ignored; `keyEnv` unset or empty fails — verified by a new test under `bun test`.
- [ ] C2: The `openai-compatible` adapter sends the request of B32 to a local test server; the key appears in no error message or returned value — verified by a new test under `bun test`. The `response_format` schema uses only types, enums, required and `additionalProperties: false`; the bounds of B11 are enforced in code.
- [ ] C3: B13 holds: one retry only for an invalid answer (missing, empty, refusal, bad JSON, schema mismatch), none for timeout, transport or status errors; 20 second deadline per request; messages carry status or error class and never the body; B12 raises difficulty below 0.5 — verified by a new test under `bun test`.
- [ ] C4: Eligibility drops rungs with the reasons of B15 in order, split into the profile-free and profile-dependent step; B16 lists every rung with all reasons — verified by a new test under `bun test`.
- [ ] C5: Selection follows B17–B19 (`critical`, `start`, `start_substituted`), is a pure function without randomness, and exposes a selection rule version — verified by a new test under `bun test`.
- [ ] C6: `docs/cli.md` has an experimental section on the configuration file and what is sent to the provider; `bun run check`, `bun run build`, `bun test` pass.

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
- **Message:** `feat: auto-select task 02: configuration, profile and selection`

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
