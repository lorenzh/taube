# Task 02: Configuration, profile and selection

**Origin:** plan
**Path:** normal
**Status:** incomplete — accepted by the owner with known defects C3/C7 and C4 (spec A3); verifier verdict unchanged
**Verify attempts:** 4 / 4 (one extra attempt granted, A2)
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

Packet repair 1 of 1 (2026-12-02, main session), copied from the approved spec because the packet omitted it:

- B28, excerpt: a record stores "the model ID the provider returned (or the configured one when it returned none)".

So an answer without a provider model ID is valid, and the adapter (B31) returns the configured model ID in its place.

## Blocking bar (spec amendment A2, user 2026-12-02)

A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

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

- [x] C1: Every invalid case of B9 fails with a message naming file and key; unknown keys are ignored; `keyEnv` unset or empty fails — verified by a new test under `bun test`.
- [x] C2: The `openai-compatible` adapter sends the request of B32 to a local test server; the key appears in no error message or returned value — verified by a new test under `bun test`. The `response_format` schema uses only types, enums, required and `additionalProperties: false`; the bounds of B11 are enforced in code.
- [ ] C3: B13 holds: one retry only for an invalid answer (missing, empty, refusal, bad JSON, schema mismatch), none for timeout, transport or status errors; 20 second deadline per request; messages carry status or error class and never the body; B12 raises difficulty below 0.5 — verified by a new test under `bun test`.
- [ ] C4: Eligibility drops rungs with the reasons of B15 in order, split into the profile-free and profile-dependent step; B16 lists every rung with all reasons — verified by a new test under `bun test`.
- [x] C5: Selection follows B17–B19 (`critical`, `start`, `start_substituted`), is a pure function without randomness, and exposes a selection rule version — verified by a new test under `bun test`.
- [ ] C7: a valid answer without a provider model ID succeeds and returns the configured model ID (B28, B31) — verified by a test under `bun test`.
- [x] C6: `docs/cli.md` has an experimental section on the configuration file and what is sent to the provider; `bun run check`, `bun run build`, `bun test` pass.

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
| 1 · 2026-12-02 | C1, C2, C3, C5, C6 | Yes | HEAD `f36a9d6f3d6c04f62f77c862fe3cce04556647a8`. Implementation diff SHA-256 `c9ab5953189680c4a1e623e54a8a60cc217907afb71bc0a3dd241b3fbb4246d8` covers the binary diff against HEAD followed by seven untracked files as binary additions in status order. `bun run check` passed (72 files), `bun run build` passed, `bun test` passed (264 pass, 3 skip, 0 fail), and `git diff --check` passed. The first sandboxed suite hit socket and subprocess restrictions. The rerun used an exact temporary snapshot with an isolated home, fake adapter fixtures and loopback access. Five focused tests passed on the snapshot and each failed after its corresponding temporary mutation. Independent inventory, provider and selection results are below. |
| 2 · 2026-12-02 | C1, C2, C3, C5, C6, C7 | Yes | HEAD `f36a9d6f3d6c04f62f77c862fe3cce04556647a8`. SHA-256 of the reviewed diff (binary diff against HEAD followed by the seven untracked paths as binary additions in lexicographic order) `fc514a6ae54e3eda45d5d75bdf04d0d08e8853e41ad58482c50ed51f9683eec2`. Implementation-only SHA-256 `7d6daece47ee6810015cbe6254f73682e31f527b5cd7090512b0199dd8c9b028`. `bun run check` passed (72 files), `bun run build` passed on the candidate and HEAD, and `git diff --check HEAD` passed. The restricted `bun test` invocation hit socket and subprocess restrictions. The full loopback-enabled `bun test` run on an exact temporary snapshot with an isolated home and fake adapters exited successfully (268 pass, 3 skip, 0 fail). Six focused tests each failed under the corresponding temporary mutation. An independent malformed effort snapshot probe failed its eligibility assertion. |
| 3 · 2026-12-02 | C1, C2, C5, C6 | No | HEAD `7345bc1c4aee08c32e5821fd900cc28836cbdbc5`. Reviewed diff SHA-256 `64659ef042329e5337c3367c684cb2ccf04370437efea98aafc19cb3e87b444d` covers the binary diff against HEAD, including the A1 log row, followed by the seven untracked paths as binary additions in lexicographic order. Implementation-only SHA-256 `d9d345140f1781876cc4fbc3fc6e68e46e8ffdc1688fe8e4822f4dfe50d20005`. On an exact temporary copy of the reviewed paths, `bun run check` passed (72 files), both candidate and HEAD passed `bun run build`, and `bun test` passed (316 pass, 3 skip, 0 fail) with loopback access, isolated Taube state and fake adapter launchers. The restricted run hit socket and subprocess restrictions. Focused fixtures passed (138 tests). Six targeted tests failed under their corresponding temporary mutations. `git diff --check HEAD` passed. Independent probes reproduced the C3, C4 and C7 failures below. |
| 4 · 2026-12-02 | C1, C2, C5, C6 | No | HEAD `5256c161f34530c6519403eabe19ee8f0b1530ec`. Implementation diff SHA-256 `f5b040cc82a8471adf3f6c9688b5b55d81ee8923770db53046b8e272f9a0da93` covers the binary diff against HEAD followed by the seven untracked paths as binary additions in lexicographic order. `bun run check` passed (72 files), `bun run build` passed on candidate and HEAD, and `bun test` passed (324 pass, 3 skip, 0 fail) on an exact temporary copy of the reviewed paths with an isolated home, fake adapter launchers and loopback. `git diff --check HEAD` passed. Six focused tests passed on the candidate and failed after their corresponding temporary mutations. Independent probes verified the attempt 3 cases and reproduced two one-fault failures under A2. |

**Verifier:** requested Codex `gpt-6.2-sol` high. Effective model and effort unverified.

**Verdict:** not met. C3, C4 and C7 failed. Attempt 4 of 4 is complete.

- C1 passed. The configuration suite covers B9 rejections and the file and key diagnostics. Removing empty-credential validation failed the focused test. An independent fixture used a directory at `config.json` to trigger a read failure. It also checked that unknown keys are ignored and ladder order is preserved.
- C2 passed. Loopback tests asserted the POST path, bearer header, unmodified brief, strict schema and sanitized errors. A temporary mutation that disabled strict mode failed the request test. The independent fake provider echoed the credential in criterion text. The adapter failed with `InvalidAnswerError` without returning or printing the credential.
- C3 failed at `src/auto/decision.ts:71–74`. A loopback provider returns a B11-valid review profile as JSON text in `choices[0].message.content` and returns `model: 42` in the envelope. This single malformed metadata field causes two requests and `InvalidAnswerError` although the answer content is valid. The same content with `model: "provider-id"` succeeds in one request. A2 allows a single malformed field as blocking evidence. Missing or invalid answer content, status, transport, 20-second deadline and difficulty tests passed. The independent loopback deadline probe timed out a stalled body after 20 seconds with one request. Removing the retry failed the missing-content test.
- C4 failed at `src/auto/inventory.ts:164–171` and `src/auto/inventory.ts:254–268`. In a temporary copy of `fixtures/model-agent.ts`, add `if (params.value === fast.value) delete configOptions[0].currentValue` immediately after line 143 in the `efforts` scenario. The fixture normally renames the selector during each requested switch. The single missing field prevents the fast query from being confirmed and discards the next selector ID. The basic model receives a request with the old ID and its otherwise healthy query fails. With rungs `standard-id/low`, `fast[effort=high]/high` and `basic/null`, eligibility reasons were `[]`, `[effort_unknown]`, `[effort_unknown]`. The unchanged fixture reports all three eligible. Built HEAD reports `basic: []` in the missing-field case and the candidate reports `basic: null`. The usual selector rename is part of the requested model switch and occurs in the control. The only injected fault is the missing field.
  - The attempt 3 reproduction with a valid renamed model selector and malformed effort option type now drops only fast. Reusing the previous selector broke its focused test. In the attempt 3 model-removal probe, basic now remains eligible. The remaining change to fast is the carry note below.
- C5 passed. The tests cover all three strategies, rule version, repeatability and profile fields that do not affect selection. Selecting the first eligible rung for a critical profile failed the focused test. An independent selection oracle matched 252 cases.
- C6 passed. `docs/cli.md:45` marks the configuration experimental and describes the provider request and credential setup. All three required Bun commands passed.
- C7 failed at `src/auto/decision.ts:72–74` for the one-field C3 reproduction. A numeric envelope value supplies no provider model ID, and the valid B11 answer is rejected before the configured ID can be used. The absent and blank field tests passed and detected a wrong fallback in the temporary mutation. The exact attempt 3 field-name collision also passed. With the fake bearer key `failure_cost` and the provider model omitted, the candidate returned the configured model in one request.

## Task review

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Rules in force obeyed? | Yes | TypeScript uses the pinned ACP SDK and adds no dependencies. The docs mark the configuration experimental. Inventory remains behind the effort-discovery dynamic import, and the new selection modules have no CLI entry point in this task. |
| 2 | Stayed inside the surface? | Yes | The authorized inventory module and test, four new modules, three new tests and CLI docs account for the implementation diff. |
| 3 | Work finished? | No | Two independent one-field faults still fail C3, C4 and C7. Built HEAD and candidate matched on help, ordinary dispatch after normalizing generated UUIDs, plain surfaces, and standard all-target and targeted effort discovery. The Task 01 cache, eviction, override and deadline tests passed. The missing-field probe still regresses Task 01 effort output for the later healthy model. |
| 4 | Diff legible without author reasoning? | Yes | Configuration, the provider retry loop, the two eligibility stages, and model selector confirmation and effort validation are traceable directly. Both blocking findings have standalone reproductions. |

**Verdict:** not clean.

| Note | Mark | Why |
|---|---|---|
| Malformed provider model metadata | blocking | A single non-string envelope field causes valid answer content to be retried and prevents the configured model fallback. |
| Missing current model value on switch | blocking | A single missing field causes the next healthy effort query to fail after the normal selector rename. |
| Model removed from the selectable list during discovery | carry | To reproduce, remove fast from the switch reply's option list at `fixtures/model-agent.ts:143` while the reply still confirms fast as current and lists its effort. The check at `src/auto/inventory.ts:190–192` reports fast as unknown. HEAD reports `["high"]`. Both report `basic: []`. The selectable model list changes during the operation, so A2 leaves this behavior for branch review. |
| Verification scope | recorded | Live providers, real adapters, three skipped native-plugin smoke tests, Windows, remote CI and amendment A1 were outside verification. Historical evidence patches were not read. No commit was made. |
