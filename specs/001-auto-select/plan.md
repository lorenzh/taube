# Plan: Automatic selection of harness, model and effort — slice 1

**Spec:** [spec.md](spec.md)
**Approved version:** `6d5ecf8d5f78978a0995c91173c1e4e5d00735e6`, execution agreement variant A (log.md, "Spec approval")
**Execution decisions considered:** None

## In one minute

- **Vorgehen:** Neue Logik kommt in eigene Dateien unter `src/auto/`. Der bestehende Dispatch bekommt nur wenige Einhängepunkte, die ohne `auto` nichts tun.
- **Aufgabe 1:** `surfaces --models --efforts` und ein Zwischenspeicher für Modelle und Efforts.
- **Aufgabe 2:** Konfiguration, Aufruf des Anbieters zur Einstufung und die feste Auswahlregel.
- **Aufgabe 3:** Record-Speicher, `taube records`, Löschen zusammen mit der Session.
- **Aufgabe 4:** `dispatch auto` im Vorder- und Hintergrund, strenge Bestätigung, Entfernen der Key-Variable.
- **Aufgabe 5:** Messwerte je Turn, Tokens und Kosten nur mit aufgezeichneten Beispielen je Adapter.
- **Aufgabe 6 (nachträglich, Ergänzung A1):** Zweiter Adapter `acp` für die Einstufung über ein Harness mit konfiguriertem Modell. Läuft nach Aufgabe 5; die Aufgaben 1 bis 5 bleiben unverändert.
- **Doku:** Jede Aufgabe dokumentiert ihren Teil und markiert ihn als experimentell.
- **Hauptrisiko:** Ein normaler Dispatch ändert versehentlich sein Verhalten. Die bestehenden Tests laufen deshalb nach jeder Aufgabe vollständig.
- **Zweites Risiko:** Die Beispiele für Tokens und Kosten stammen aus echten, kurzen Läufen der drei Adapter; sie sind aufgezeichnet.

## Approach

Build order is inventory, selection core, record store, dispatch integration, measures. Each task ends
green on `bun run check`, `bun run build` and `bun test`.

**Module layout.** New code lives in `src/auto/`: `inventory.ts`, `config.ts`,
`decision.ts` (adapter interface and `openai-compatible`), `profile.ts` (instruction,
JSON schema, validation), `select.ts` (pure eligibility and selection), `run.ts` (the
B5 step order), `records.ts` (`node:sqlite`, one file `records.sqlite` in the Taube
home), `measures.ts`. Modules are imported dynamically, so a dispatch without `auto`
loads none of them (B3).

**Flag parsing.** `src/cli.ts` accepts `auto` as target for `dispatch` only. It decides
auto or not per the B1 table before the existing target and `--accept-edits` checks.

**Order of steps (B5, B6).** `run.ts` performs everything before registration and returns
a plan: chosen target, settings, and the record draft. Errors thrown there print one
`taube:` line naming the step and produce no stdout. `runDirectAcp` receives the plan as
an optional argument. For an auto dispatch, a failure before or during `startSession`
is rethrown instead of being turned into a JSON result. In detach mode the parent still
reads the prompt and forks; the worker runs `run.ts` before `runDirectAcp` and reports a
failure through the existing registration message, so no receipt is printed.

**Hooks in the dispatch path.** One optional observer on `runDirectAcp`/`runAdapter`.
The record `selected` is written right after `onRegistered` and before `runAdapter`, so
before `resolveAdapter` can fail (B22, B27). Further hooks: adapter environment filter
(B33), the strict confirmation where `verifySelection` runs before the first prompt, so a
later `config_option_update` is covered (B20), prompt sent, tool call events, usage
events, and the outcome classification inside `runAdapter`, from the prompt-sent flag and
the raw failure (B22). The JSON result of `runDirectAcp` gains `auto` (B21). `DispatchFailure` gains `auto_rejected` with `reason` and
`auto_record_failed`. `sessionConfiguration.configure` reports which stage failed through
a typed error that only the auto path maps to a reason; a `RequestError` passes through
unwrapped so the authentication handling stays, and messages for a normal dispatch stay
byte-identical.

**Before registration.** `run.ts` hands the prompt it read on as `prompt` with
`promptFile: undefined`. It checks `sessionRecordPath` for a duplicate `--request-id`
before any probe or provider call; the link at registration stays as the race check. It
takes an `AbortSignal` with signal handlers installed, so probes in their own process
group are stopped. The detach registration message carries the chosen target and the
`auto` object, because the parent knows neither. The worker registers no session once
its IPC channel has closed.

**Turn boundaries (B23)** come from the same `start`, `end` and `close` calls as the turn
journal. **Tool tracking (B24, B25)** uses its own per-turn map (first kind, last status,
last diff content), not `PermissionTools`, which drops entries. Added and removed lines
are counted with a Myers line diff, without a new dependency.

**Provider schema.** The `response_format` uses only the strict subset (types, enums,
required, `additionalProperties: false`); `profile.ts` enforces the numeric, length and
count bounds of B11.

**Inventory.** A probe session sets each advertised model and reads the effort selector,
reusing `probeSession` and `sessionConfiguration`. The 15 second discovery deadline
applies per target for model discovery; effort probing gets its own deadline of 60
seconds per target (research: a full Claude probe took about 11 seconds).

**Provider call.** `fetch` with `AbortSignal.timeout(20_000)` per request; no new
dependency. Tests run a local HTTP server.

**Prune (B30).** `sessions-prune.ts` deletes the record by session ID before the journal
and the session file, inside the existing prune lock.

**Usage fixtures (B26).** Preparation (main session) recorded two short real turns per
adapter with a scratch probe on 2026-12-02: `usage_update` events and `session/prompt`
results, identifiers removed, adapter version in each file
(`evidence/usage-*.json`, summary in `baseline.md`). Task 05 turns them into test
fixtures. A value without such evidence stores `null`.

## Surface touched

| Component / file | What changes | Existing tests covering it |
|---|---|---|
| `src/cli.ts` | `auto` target and values, `--efforts`, `records`, help | `test/cli.test.ts`, `test/models-cli.test.ts` |
| `src/model-discovery.ts`, `src/targets.ts` | effort discovery, environment filter | `test/models-cli.test.ts` |
| `src/adapter.ts` | variable removal from adapter environments | `test/adapter.test.ts` |
| `src/direct-acp.ts`, `src/direct-session.ts` | observer hooks, strict confirmation, typed selection errors | `test/dispatch-io.test.ts`, `test/turn-journal-dispatch.test.ts`, `test/session-send-cli.test.ts`, `test/session-resume-cli.test.ts` |
| `src/detach.ts` | auto selection in the worker, `auto` in the receipt | `test/detach.test.ts` |
| `src/sessions.ts`, `src/permission.ts` | `auto` object in the session record, new failure codes | `test/session-store.test.ts`, `test/sessions-wait.test.ts` |
| `src/session-cli.ts` | `taube records` shares the scope flags of `sessions` | `test/sessions-cli.test.ts` |
| `src/turn-journal.ts` | turn boundaries observable | `test/turn-journal-writer.test.ts` |
| `plugins/` skill docs | only if they list the `dispatch` syntax | `test/plugins.test.ts` |
| `src/sessions-prune.ts` | record deletion | `test/sessions-prune.test.ts` |
| `src/auto/*` (new) | selection, records, measures | none |
| `fixtures/model-agent.ts`, `fixtures/agent.ts` | effort, usage, tool-call scenarios | used by the tests above |
| `docs/cli.md` | experimental `auto`, configuration, inventory, `records` | none |

## Coverage

| Contract behavior or execution decision | Task · criterion that settles it |
|---|---|
| B8, effort part of B35/B36 | 01 · C1–C5 |
| B9, B10 | 02 · C1 |
| B11–B14, B31, B32 | 02 · C2, C3 |
| B15–B19 | 02 · C4, C5 |
| B28–B30 | 03 · C1–C4 |
| B1–B4 | 04 · C1 |
| B5–B7 | 04 · C2, C3 |
| B20–B22, B27, execution decision D1 | 04 · C4, C5 |
| B33 | 04 · C6 |
| B23–B25 | 05 · C1, C2 |
| B26 | 05 · C3 |
| B34–B36 | 01 C5, 02 C6, 03 C5, 04 C7, 05 C4 |
| Amendment A1: B37 | 06 · C1 |
| Amendment A1: B38, model ID of B40 | 06 · C2 |
| Amendment A1: B39 | 06 · C3 |
| Amendment A1: B40, B41 | 06 · C4 |
| Amendment A1: B42 | 06 · C5 |

**Unmatched rows:** None.

## Execution routing

| Task | Complexity | Why | Implement | Verify and task review |
|---|---|---|---|---|
| 01 | medium | Extends existing discovery | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |
| 02 | medium | New, mostly pure modules | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |
| 03 | medium | Persistence and prune order | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |
| 04 | high | Failure ordering, detach, public contract | Taube codex `gpt-6.2-astra` high | Taube codex `gpt-6.2-sol` high |
| 05 | high | Event semantics across three adapters | Taube codex `gpt-6.2-astra` high | Taube codex `gpt-6.2-sol` high |
| 06 | medium | Amendment A1: second decision adapter over the existing ACP session code; runs after task 05 | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |

**Branch review:** comprehension Taube claude `opus` high · correctness Taube codex `gpt-6.2-astra` high
**Allowed fallback:** as in the spec's execution agreement, "Ordered fallbacks"

## Plan review

**Reviewer:** requested Taube `claude` `opus` high; effective `selection.confirmed` `opus` / `high`, `reportedModel` `claude-opus-5-5`, Taube session `162ccc5d`. The report's own line "native subagent" is a wrong self-report.
**Independent context:** fresh ACP session in a detached worktree at `f3c4234`; Anthropic. Verdict: needs-correction. It had only the file read tool.

| Finding | Resolution |
|---|---|
| F1 blocking: record write placed after a step that can fail | Accepted: written after `onRegistered`, before `runAdapter`. |
| F2 blocking: fixture capture without owner, method or check | Resolved: preparation owns it; captured with adapter versions, identifiers removed, checked by search. The turns ran on the user's logins as two one-word prompts per adapter. |
| N1, N2, N6: prompt read twice, late request-ID check, signals | Accepted, "Before registration". |
| N3: outcomes B22 does not name | Execution decision D1 in the spec. |
| N4, N5: typed errors, strict check placement, receipt target | Accepted, "Hooks" and "Before registration". |
| N7, N10: tool tracking, line diff, turn timing | Accepted. |
| N8: prune details | Accepted, task 03 criteria. |
| N9: surface table gaps | Rows added. |
| N11: provider schema subset, `node:sqlite` under Bun | Accepted; sqlite tests run the CLI under Node. |
| N12: task 03 too large | Accepted: record store is task 03, integration 04, measures 05. |

## Risks

- A normal dispatch changes behaviour: full test suite at every task; task 04 criterion compares a non-auto dispatch (B3).
- Detach: a parent that dies during the profile call leaves the worker running. The worker must not register a session once its IPC channel has closed (task 04).
- `node:sqlite` writes from several processes: busy timeout and one statement per write (task 03).
- Usage fields differ per adapter: fixtures only from real captures (task 05).
- Effort probing is slow with many models: cache of 24 hours and a deadline per target (task 01).
- A signal during probes or the profile call leaves adapters running (task 04).
- A large diff makes line counting slow inside the update handler (task 05).
- Providers reject schema constraints in strict mode (task 02).

## Technical completion

**Status:** done
**Owner:** main session
**Checked version:** this file in the commit "docs: finish the plan and prepare the task packets"
**Review disposition:** all findings accepted or resolved above; one round used
**Next:** Preparation (no human Plan gate)

## Human Plan approval

**Requirement:** Not required
