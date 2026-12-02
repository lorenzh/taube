# Task 06: `acp` decision adapter

**Origin:** amendment A1 (user, 2026-12-02, after approval)
**Path:** normal
**Status:** open
**Verify attempts:** 0 / 3
**Compiled against constitution ratified:** no constitution exists
**Complexity:** medium — a second adapter behind an existing interface, over existing ACP session code
**Implement tier:** sol · **Verify and task review tier:** sol
**Routes:** implement: Taube `codex` `gpt-6.2-sol` high; verify and task review: Taube `codex` `gpt-6.2-sol` high, fresh session
**Fallbacks and limits:** one unchanged retry, then the implementer moves to `gpt-6.2-astra` high (the verifier to `gpt-6.2-astra` high), again with one retry. 3 task attempts; a defective packet gets one repair. At exhaustion the pull request stays a draft marked incomplete.
**Runs after:** task 05. It needs the modules of task 02 and the dispatch wiring of task 04.

## Goal

The profile call can run through a harness: `auto.adapters.profile.type` `acp` with `target`, `model` and optional `effort`. The `openai-compatible` adapter keeps working unchanged.

**Current state:** compile this line against the branch head when the task starts. Expected then: `src/auto/config.ts` accepts only `openai-compatible`; `src/auto/decision.ts` holds the adapter interface of B31 and the `openai-compatible` adapter; `src/auto/profile.ts` holds the request, retry and validation of B11 to B13; the dispatch wiring removes the `keyEnv` variable for every auto dispatch (B33). The unregistered probe session lives in `src/model-discovery.ts` (`probeSession`), model and effort confirmation in `src/direct-session.ts` (`sessionConfiguration`).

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

## Behaviour to deliver (copied from amendment A1 of the spec)

- B31. The profile call goes through a decision adapter: it receives an instruction, an input text, a JSON schema and a deadline, and returns the parsed answer, the provider's model ID and the duration.
- B37. `auto.adapters.profile.type` is `openai-compatible` (B9, B32) or `acp`. An `acp` adapter has `target` (`codex`, `claude` or `grok`) and `model` as non-empty strings, and an optional `effort` that is a non-empty string or `null`. An absent or `null` effort means Taube sets none and the harness default applies. `baseUrl` and `keyEnv` are not required for `acp` and are ignored. Any other `type`, a missing or blank `target` or `model`, an unknown target or a blank effort fails per B6; the message names the file and the key. The profile target does not have to appear in the ladder.
- B38. The `acp` adapter serves one request with one fresh ACP session on its target, started through the existing adapter resolution in a new empty temporary directory that Taube removes afterwards. Before the prompt, the adapter must confirm the configured model, and the effort when one is configured, by the rule of B20. Taube never requests an edit mode for this session. The prompt holds the instruction, the JSON schema and the input text, and tells the model to answer with one JSON object and to use no tools. The answer is the final assistant message of the turn. Taube accepts a JSON object, with or without one surrounding Markdown code fence, and validates it in code against B11.
- B39. For `acp`, B13 holds with these replacements. An invalid answer is a missing or empty final message, text that is not one JSON object, or an object that does not match B11; it gets one second request in a new session. Each request has its own deadline of 60 seconds from adapter start to the final message; at the deadline Taube cancels the turn and closes the adapter. An adapter that cannot be started, a required authentication, a model or effort that is not confirmed, a permission request, a turn that does not end as completed, a deadline, or a second invalid answer fails per B6 without a further request. The message carries the failure code or error class and never text of the answer.
- B40. A profile session is not a task session. Like the inventory probe it is not registered, appears in no `sessions` output, gets no record of its own and no turn journal. The record of the dispatch (B28) stores the adapter type `acp` and, as model ID, the model the adapter reported for the turn, or the confirmed model ID when it reported none. Request count and total duration are stored as for the other adapter.
- B41. B33 applies only to an `openai-compatible` adapter. With `acp`, Taube changes no environment variable.
- B42. `docs/cli.md` describes both adapter types and their keys. It states that with `acp` the brief is sent to the provider behind the configured harness and model, that the call uses the login of that harness, and that it starts a session of its own before the task session. B35 and B36 cover the adapter.
- B6, for reference: a failure before the task session prints one message on stderr, nothing on stdout, writes no record and exits 1.
- B20, for reference: a model or effort counts as confirmed only when it is advertised, setting it succeeds and the adapter's confirmation equals the requested value; a missing confirmation is a failure.

## Blocking bar (spec amendment A2, user 2026-12-02)

A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

## Files to read

| Path | Why |
|---|---|
| `AGENTS.md` | repository rules |
| `specs/001-auto-select/spec.md`, section "Amendments after approval" | source of the behaviour |
| `src/auto/config.ts`, `src/auto/decision.ts`, `src/auto/profile.ts` | the interface and the existing adapter |
| `src/model-discovery.ts`, `src/direct-session.ts`, `src/direct-acp.ts`, `src/adapter.ts` | unregistered sessions, confirmation, final message, adapter start |
| `fixtures/model-agent.ts` and the tests that use it | fake adapter for tests |
| the dispatch wiring of task 04 | where the adapter is built and where B33 is applied |

## Files this task may change

- `src/auto/config.ts`, `src/auto/decision.ts`, `src/auto/profile.ts`
- a new module `src/auto/acp-decision.ts`
- the auto dispatch wiring, only for choosing the adapter by type and for B41
- `fixtures/model-agent.ts`: new scenarios only
- new tests `test/auto-acp-decision*.test.ts`, and additions to `test/auto-config*.test.ts`
- `docs/cli.md`

**Out of bounds:** everything else, including `package.json`, `plugins/` manifests and other task records.
**Workspace:** `/home/lorenz/projects/taube-auto-select`, branch `feature/auto-select`. Do not push, do not open or edit pull requests, do not dispatch other agents.

## Acceptance criteria

- [ ] C1: Configuration follows B37: a valid `acp` adapter with and without `effort` is accepted, also when its target is in no rung; every invalid case fails with a message naming file and key; a configuration with `openai-compatible` behaves as before — verified by a new test under `bun test`.
- [ ] C2: With a fake adapter, one request opens one fresh session in an empty temporary directory, confirms model and effort before the prompt, requests no edit mode, and returns the parsed answer, the model ID of B40 and the duration; the directory is gone afterwards — verified by a new test under `bun test`.
- [ ] C3: B39 holds: exactly one second request, in a new session, for a missing, empty, non-JSON or mismatching answer; an answer in one code fence is accepted; no second request after a start failure, required authentication, unconfirmed model or effort, permission request, non-completed turn or deadline; the deadline is 60 seconds per request and closes the adapter; messages carry a code or error class and no answer text — verified by a new test under `bun test`, with the deadline injected so the test does not wait 60 seconds.
- [ ] C4: A profile session leaves no session record, no journal and no entry in `taube sessions` (B40); with `acp` the environment of the task adapter is unchanged, with `openai-compatible` the `keyEnv` variable is still removed (B41) — verified by a new test under `bun test`.
- [ ] C5: `docs/cli.md` describes both adapter types as B42 says; `bun run check`, `bun run build` and `bun test` pass; a dispatch without `auto` loads no module under `src/auto/`.

## Baseline commands for this surface

**Captured at:** to be filled at the branch head when the task starts.

| Command | Can this task break it? | Baseline result |
|---|---|---|
| `bun run check` | yes | to be filled |
| `bun run build` | yes | to be filled |
| `bun test` | yes | to be filled |

**Known-red:** to be filled.

## On success

The verifier writes both verdicts, appends one row to `specs/001-auto-select/log.md`, and commits implementation, this record and the row.

- **Commit:** the task's changed paths, this file, `specs/001-auto-select/log.md`
- **Message:** `feat: auto-select task 06: acp decision adapter`

## Verify log

| Attempt | Criteria met | Baseline held | Notes |
|---|---|---|---|
