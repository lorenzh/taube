# Plan: Automatic selection of harness, model and effort — slice 1

**Spec:** [spec.md](spec.md)
**Approved version:** `6d5ecf8d5f78978a0995c91173c1e4e5d00735e6`, execution agreement variant A (log.md, "Spec approval")
**Execution decisions considered:** None

## In one minute

- **Vorgehen:** Neue Logik kommt in eigene Dateien unter `src/auto/`. Der bestehende Dispatch bekommt nur wenige Einhängepunkte, die ohne `auto` nichts tun.
- **Aufgabe 1:** `surfaces --models --efforts` und ein Zwischenspeicher für Modelle und Efforts.
- **Aufgabe 2:** Konfiguration, Aufruf des Anbieters zur Einstufung und die feste Auswahlregel.
- **Aufgabe 3:** `dispatch auto` im Vorder- und Hintergrund, Records, `taube records`, Aufräumen beim Löschen, Entfernen der Key-Variable.
- **Aufgabe 4:** Messwerte je Turn, Tokens und Kosten nur mit aufgezeichneten Beispielen je Adapter.
- **Doku:** Jede Aufgabe dokumentiert ihren Teil und markiert ihn als experimentell.
- **Hauptrisiko:** Ein normaler Dispatch ändert versehentlich sein Verhalten. Die bestehenden Tests laufen deshalb nach jeder Aufgabe vollständig.
- **Zweites Risiko:** Die Beispiele für Tokens und Kosten stammen aus echten, kurzen Läufen der drei Adapter vor Aufgabe 4.

## Approach

Build order is inventory, selection core, dispatch integration, measures. Each task ends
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

**Hooks in the dispatch path.** One optional observer on `runDirectAcp`/`runAdapter`:
before spawn (write record `selected`, B27), adapter environment filter (B33), strict
confirmation after `configure` (B20), prompt sent, tool call events, usage events, turn
end, terminal outcome. `DispatchFailure` gains `auto_rejected` with `reason` and
`auto_record_failed`. `sessionConfiguration.configure` reports which stage failed through
a typed error that only the auto path maps to a reason; messages for a normal dispatch
stay byte-identical.

**Inventory.** A probe session sets each advertised model and reads the effort selector,
reusing `probeSession` and `sessionConfiguration`. The 15 second discovery deadline
applies per target for model discovery; effort probing gets its own deadline of 60
seconds per target (research: a full Claude probe took about 11 seconds).

**Provider call.** `fetch` with `AbortSignal.timeout(20_000)` per request; no new
dependency. Tests run a local HTTP server.

**Prune (B30).** `sessions-prune.ts` deletes the record by session ID before the journal
and the session file, inside the existing prune lock.

**Usage fixtures (B26).** Before task 04, preparation records one short real turn per
adapter (all ACP `session/update` events and the `session/prompt` result), removes
identifiers, paths and text, and stores the captures under `specs/001-auto-select/evidence/`.
Task 04 turns them into test fixtures. An adapter that cannot be recorded gets no mapping
and stores `null`.

## Surface touched

| Component / file | What changes | Existing tests covering it |
|---|---|---|
| `src/cli.ts` | `auto` target and values, `--efforts`, `records`, help | `test/cli.test.ts`, `test/models-cli.test.ts` |
| `src/model-discovery.ts`, `src/targets.ts` | effort discovery, environment filter | `test/models-cli.test.ts` |
| `src/adapter.ts` | variable removal from adapter environments | `test/adapter.test.ts` |
| `src/direct-acp.ts`, `src/direct-session.ts` | observer hooks, strict confirmation, typed selection errors | `test/dispatch-io.test.ts`, `test/turn-journal-dispatch.test.ts`, `test/session-send-cli.test.ts`, `test/session-resume-cli.test.ts` |
| `src/detach.ts` | auto selection in the worker, `auto` in the receipt | `test/detach.test.ts` |
| `src/sessions.ts`, `src/permission.ts` | `auto` object in the session record, new failure codes | `test/session-store.test.ts`, `test/sessions-wait.test.ts` |
| `src/sessions-prune.ts` | record deletion | `test/sessions-prune.test.ts` |
| `src/auto/*` (new) | selection, records, measures | none |
| `fixtures/model-agent.ts`, `fixtures/agent.ts` | effort, usage, tool-call scenarios | used by the tests above |
| `docs/cli.md` | experimental `auto`, configuration, inventory, `records` | none |

## Coverage

| Contract behavior or execution decision | Task · criterion that settles it |
|---|---|
| B8 | 01 · inventory output, cache and probe failure |
| B9, B10 | 02 · configuration validation |
| B11–B14, B31, B32 | 02 · profile and decision adapter |
| B15–B19 | 02 · eligibility and selection rule |
| B1–B7 | 03 · flag table, step order, failures before registration |
| B20–B22, B27 | 03 · strict confirmation, `auto` object, outcomes, record writes |
| B28–B30, B33 | 03 · record store, `taube records`, prune, key removal |
| B23–B26 | 04 · measures and usage mappings |
| B34–B36 | 01–04 · each documents and marks its own surface; 04 checks completeness |

**Unmatched rows:** None.

## Execution routing

| Task | Complexity | Why | Implement | Verify and task review |
|---|---|---|---|---|
| 01 | medium | Extends existing discovery | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |
| 02 | medium | New, mostly pure modules | Taube codex `gpt-6.2-sol` high | Taube codex `gpt-6.2-sol` high |
| 03 | high | Failure ordering, detach, public contract, persistence | Taube codex `gpt-6.2-astra` high | Taube codex `gpt-6.2-sol` high |
| 04 | high | Event semantics across three adapters | Taube codex `gpt-6.2-astra` high | Taube codex `gpt-6.2-sol` high |

**Branch review:** comprehension Taube claude `opus` high · correctness Taube codex `gpt-6.2-astra` high
**Allowed fallback:** as in the spec's execution agreement, "Ordered fallbacks"

## Plan review

**Reviewer:** pending
**Independent context:** pending

## Risks

- A normal dispatch changes behaviour: full test suite at every task; task 03 criterion compares a non-auto dispatch (B3).
- Detach: a parent that dies during the profile call leaves the worker running. The worker must not register a session once its IPC channel has closed (task 03).
- `node:sqlite` writes from several processes: busy timeout and one statement per write (task 03).
- Usage fields differ per adapter: fixtures only from real captures (task 04).
- Effort probing is slow with many models: cache of 24 hours and a deadline per target (task 01).

## Technical completion

**Status:** pending plan review

## Human Plan approval

**Requirement:** Not required
