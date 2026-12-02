# Spec: Automatic selection of harness, model and effort — slice 1

**Change request:** "dispatch --model auto --harness auto --effort auto oder short dispatch --auto automatisch ein model für einen gewissen prompt zu starten und das ergebniss im hintergrund zu evaluieren"
**Lane:** full — public CLI contract, a first provider client with key configuration, a local database, and task text that leaves the machine.

**Status: APPROVED on 2026-12-02 (version `6d5ecf8`, with the execution agreement amended to variant A). Cold challenge: not-ready after the focused recheck; the remaining items were resolved by the author and are not re-verified.**

**Amended by the user on 2026-12-02 after approval: A1 adds the `acp` decision adapter (B37 to B42, see "Amendments after approval"). The amendment has had no cold challenge.**

The overall concept is in [concept.md](concept.md). It has four delivery slices. This spec covers the first one.

## In one minute

- **Was sich ändert:** `taube dispatch auto` wählt Harness, Modell und Effort selbst. Es geht auch teilweise: `dispatch codex --model auto` oder ein festes Modell mit `--effort auto`.
- **Dein Brief verlässt dafür den Rechner:** Ein Modell bei einem von dir konfigurierten Anbieter stuft ihn ein, mit einem Aufruf und bei ungültiger Antwort einem zweiten (Art, Schwierigkeit, Fehlerkosten, Bedarf, Abnahmekriterien). Wer das ist, legst du in der Config fest: ein Harness mit einem Modell deiner Wahl (Adapter `acp`, etwa Codex mit `gpt-6-luna` oder Claude mit `haiku`, ohne eigenen Key) oder ein Anbieter über API-Key (Adapter `openai-compatible`).
- **Danach entscheidet eine feste Regel ohne Modell:** Du legst eine Leiter aus Stufen von billig nach teuer fest und je Schwierigkeit eine Startstufe. Taube nimmt die Startstufe, bei unsicherer Einstufung eine Schwierigkeit höher, bei hohen Fehlerkosten die teuerste. Stufen, die gerade nicht laufen können, fallen vorher weg; dann rückt die nächste teurere nach, und wenn es keine teurere gibt, die teuerste verbliebene.
- **Fehler brechen ab:** Fehlt Config oder Key, scheitert die Einstufung oder bleibt keine Stufe übrig, startet keine Session. Es gibt keinen stillen Rückfall.
- **Record:** Jeder Lauf, für den eine Stufe gewählt wurde, bekommt einen Record mit Entscheidung und Messwerten: Dauer, Turns, Tool-Aufrufe, Tokens und Kosten, soweit das Harness sie meldet. Bei Codex sind die Tokens nur die der letzten Anfrage. Der Änderungsumfang zählt nur Edits über Tool-Aufrufe, keine Änderungen durch Shell-Befehle.
- **Neu dazu:** `surfaces --models --efforts` zeigt die Efforts je Modell. `taube records` zeigt die Records.
- **Experimentell:** Das Feature ist in Hilfe und Doku als experimentell gekennzeichnet. Es kann sich inkompatibel ändern oder ganz entfallen, ohne Migration von Config oder Records.
- **Unverändert:** Ohne `auto` verhält sich `dispatch` exakt wie heute, ohne Modellaufruf und ohne Record.
- **Nicht in dieser Scheibe:** Bewertung der Arbeit, Einordnung von Folgenachrichten, Lernen aus Ergebnissen, Kontrollanteil. Das sind die Scheiben 2 bis 4 im Konzept.
- **Bitte prüfen:** der Abschnitt "Proposed by the author", vor allem der Zuschnitt auf Scheibe 1, der Abbruch bei Fehlern, dass Grok für Schreibaufgaben ausscheidet, und dass Taube die Key-Variable aus der Umgebung des Harness entfernt. Nachträglich ergänzt: der Adapter `acp` mit 60 Sekunden Frist je Aufruf.

## Problem

An orchestrator that dispatches through Taube chooses target, model and effort by hand. The owner's earlier project spatz recommended a pair but did not run the task, so it had to reconstruct what ran, and a third of its suggestions never got a result (92 reports for 139 suggestions, `spatz/docs/measurements.md:125-135`). Taube runs the task itself. It can choose the pair and record what happened without a report from the agent.

## Current behaviour

**Read at:** `e619c61837c72cca7076f3d1e90493c36dc5b720` (`origin/main`, package version 0.1.12).

Verifiable in the repository at that commit:

- `dispatch` requires a positional target. An unknown target fails with `Choose one target: codex, claude, grok.` (`src/cli.ts:164-165`).
- `--model` and `--effort` are free strings (`src/cli.ts:176-177`). There is no `auto` value.
- Taube opens the ACP session first, then applies model and effort. A value the session does not advertise fails (`src/direct-session.ts:265-288`). A confirmation that differs from the request fails; a missing confirmation is accepted (`src/direct-session.ts:133-147`).
- `surfaces --models` returns `modelIds` and, when the adapter advertises modes, `modeIds`. It returns no efforts (`src/model-discovery.ts:94-104`). Discovery depends on the working directory, because a local `.acpxrc.json` can replace the launcher (`src/adapter.ts:35-36`, `124-131`).
- The session record stores the requested and confirmed selection, the last context window and, for Claude, `reportedModel` (`src/sessions.ts:18-57`). It has no field for a routing decision.
- Taube does not store `PromptResponse.usage`, the cost of `usage_update`, or tool calls. It reads the stop reason, the context window and the Claude model from them, and keeps some tool metadata only for a permission failure (`src/direct-acp.ts:358-405`, `519-534`).
- A permission request fails the dispatch (`src/direct-acp.ts:422-433`). `--accept-edits` exists only for Claude (`src/cli.ts:205-206`).
- A detached dispatch prints its receipt after the session is registered and before the adapter starts (`src/detach.ts:52-72`).
- `sessions send` and `sessions compact` add prompt turns to the running session. `sessions resume` and `sessions continue` start a new Taube run on the same native conversation without a model or effort request (`src/session-cli.ts:133-159`, `212-223`, `docs/resume.md`).
- The adapter and the discovery probe inherit the full environment of the Taube process (`src/adapter.ts:117-122`, `src/model-discovery.ts:23-34`).
- Taube already uses `node:sqlite` (`src/session-resume.ts:25`).

Observed outside the repository on 2026-12-02 with the pinned adapters (probe evidence, not reproducible from this commit; B26 requires fixtures before any of it is relied on):

- Efforts per model can be read without a prompt: a probe session sets each model and reads the effort option that comes back. Re-run by the author for Grok and Codex: `grok-4.5` has no `xhigh`, `gpt-6-luna` and `gpt-5.6-luna` have no `ultra`.
- Usage differs per adapter. Claude reported tokens per turn and a cost in USD. Grok reported both only in `_meta`. Codex reported the tokens of the last request and no cost (`codex-acp` 1.13.1, `dist/index.js:30838-30844`, `39950`).
- All three adapters delivered file edits as `diff` items in tool calls.
- Grok, and Claude without `--accept-edits`, stopped at an edit. Codex wrote without a request. Whether Codex does so under every user configuration is not verified.

Already done: nothing. The whole slice remains.

## Behaviour after the change

Rows marked (P) rest on a proposal by the author, listed under "Proposed by the author".

Two kinds of ACP session appear below. A **probe session** reads models and efforts, sends no prompt and creates no session record. The **task session** is the registered session that receives the brief.

### Requesting a selection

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

### Order of steps and failures before the task session

- B5. An auto dispatch runs these steps in order: read the prompt; validate the configuration (B9); check a `--request-id` for a duplicate; load or refresh the inventory (B8); apply the eligibility rules that need no profile (B15, first three); call the profile (B11); apply the remaining eligibility rule; select (B17); register the task session; write the record (B27); dispatch.
- B6. If a step before "register the task session" fails, or the registration itself fails (for example on a request ID that another caller claimed in the meantime), Taube prints one message on stderr that names the step, prints nothing on stdout in text, JSON and detach mode, prints no receipt, creates no session record and no record, and exits 1. The brief is sent to the profile provider only if every earlier step passed.
- B7 (P). `--detach` prints its receipt after the task session is registered, as today. The receipt therefore follows the selection. A failure after the receipt (B20, B27) is visible in the session record, which `sessions wait` returns, and in the record.

### Inventory

- B8. `taube surfaces --models --efforts` adds, per target, an `efforts` object that maps each advertised model ID to the list of effort IDs the adapter advertises for it. A model without an effort option maps to an empty list. A model whose effort query failed maps to `null`, and the target carries an `effortError`. `--efforts` without `--models` is a usage error. `--cwd` and a target argument work as with `--models`.
  - An auto dispatch uses an inventory cached in the Taube home. The cache key is the target, the resolved launcher command with its arguments, and the effective `CODEX_PATH`. It probes a target when the entry is missing or older than 24 hours (P). `surfaces --models --efforts` refreshes the entries it probed.
  - A target whose launcher comes from a local `.acpxrc.json` is probed on every auto dispatch and never cached.
  - If a probe fails, Taube keeps no stale entry for that target and drops its rungs with the reason `inventory_unavailable`.

### Configuration

- B9. The auto configuration is the JSON file `config.json` in the Taube home, with one top-level key `auto`:
  - `auto.ladder`: a non-empty array of rungs ordered from cheapest to most expensive. A rung has `id`, `target` and `model` as non-empty strings and `effort` as a non-empty string or `null`. `target` is `codex`, `claude` or `grok`. `null` means the model has no effort option. Rung IDs are unique.
  - `auto.start`: an object with `easy`, `medium` and `hard`, each the ID of a rung.
  - `auto.adapters.profile`: an object with `type` `openai-compatible`, and `baseUrl`, `model` and `keyEnv` as non-empty strings.
  - Unknown keys are ignored.
  - An unreadable file, invalid JSON, a missing key, a wrong type, a blank string, an unknown target, a duplicate rung ID, a start entry that names no rung, or an unset or empty environment variable named by `keyEnv` fails per B6. The message names the file and the key.
- B10. The order of the ladder is the user's statement of relative cost. Taube ships no price list and derives no order of its own.

### Profile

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

### Eligibility

- B15. Taube drops a rung for each of these reasons, checked in this order. The first three need no profile:
  1. `excluded_by_flag`: a fixed value of B1 or `--accept-edits` (B4) excludes it.
  2. `not_authenticated`: the cached check of `surfaces` says `authenticated: false` with a non-null `checkedAt`. A target that was never checked stays eligible.
  3. `inventory_unavailable`: the probe of the target failed. `effort_unknown`: the effort query for the rung's model failed. `not_advertised`: the model is not in the inventory, or the effort is not in the model's list. A rung with effort `null` needs a model with an empty list.
  4. `write_unavailable`: applies only when the profile has `needs.write` true. Then a `grok` rung is dropped, and a `claude` rung is dropped unless `--accept-edits` was given. A brief that needs no write access drops no rung for this reason.
- B16. When no rung remains after the first three reasons, or after the fourth, Taube fails per B6 and the message lists every rung with all of its reasons.

### Selection

- B17. With `failure_cost` `high`, Taube chooses the most expensive eligible rung; the strategy is `critical`. Otherwise it chooses the start rung of the effective difficulty; the strategy is `start`. If that rung is not eligible, it chooses the nearest eligible rung above it in the ladder, and if none exists, the most expensive eligible rung; the strategy is `start_substituted`.
- B18. The selection uses no model and no random draw. The same profile, configuration, inventory, authentication state and flags give the same rung.
- B19 (P). Taube never falls back to a rung, a target default or a non-auto dispatch when a step fails.

### Dispatch and result

- B20. Taube dispatches the chosen target, model and effort through the existing path. Before the prompt is sent, the adapter must confirm the rung's model, and the rung's effort when it is not `null`. Taube fails the dispatch when the model or effort is not advertised, when setting it fails, when the confirmation differs, or when a confirmation is missing; for a missing one the message is `The adapter did not confirm --model ID.` or `The adapter did not confirm --effort LEVEL.` Taube does not try another rung. The session record then carries `failure.code` `auto_rejected` and a `failure.reason`: `model_not_advertised`, `effort_not_advertised`, `set_failed`, `confirmation_mismatch` or `confirmation_missing`. `sessions wait` returns both.
- B21. `dispatch --output json`, the detach receipt and the session record carry an `auto` object: `recordId`, `rung`, `target`, `model`, `effort`, `strategy` and `cell` with `kind` and the effective `difficulty`.
- B22. The record's outcome follows the stage at which the dispatch ended:
  - Before the prompt was sent: `not_started` when the adapter could not be started or any request to it failed because authentication is required; `rejected` for every other failure of B20 and for the mode failures `mode_unavailable` and `mode_unconfirmed` of `--accept-edits`.
  - After the prompt was sent: the terminal status of the task session with its failure code, whatever the cause, authentication errors included.
  - A record whose task session is terminal while the record was never finalised shows the outcome `unknown`.

### Measures

- B23. A turn runs from sending one `session/prompt` to its response, or, when no response arrives, to the terminal failure of the task session. Such a turn has a `null` stop reason and keeps every measure observed until then. Turns added to the same task session by `sessions send` or `sessions compact` are further turns of the same record. For each turn Taube stores the duration and the stop reason.
- B24. Tool calls are counted once per distinct tool-call ID within a turn, by the kind of the first event with that ID. Later updates add no count.
- B25. Change measures come from the `diff` items of tool calls whose final status is completed. Per turn Taube stores the number of distinct paths, and the lines added and removed, summed over the calls. Two edits of the same file both count. The source is `tool_diffs`. Taube does not read or write the Git repository. A turn with no diff item has zero changes. A record whose task session never sent a prompt has `null`.
- B26. Token counts and cost are stored only through a per-adapter mapping that is backed by a recorded ACP event fixture in the test suite. Each stored value carries its source field and a scope: `turn`, `session_cumulative` or `last_request`. A value without a fixture-backed mapping, or one the adapter did not send, is `null`. Codex token counts have the scope `last_request`.
- B27. Taube writes the record with the outcome `selected` after the task session is registered and before the adapter starts. If that write fails, Taube starts no adapter, sends no prompt, ends the task session as `failed` with `failure.code` `auto_record_failed`, and exits 1. Measures and the final outcome are written when the task session reaches a terminal status. If that write fails, the dispatch output and exit code are unchanged and the record shows `unknown` (B22); a foreground dispatch also prints one warning on stderr. No measure write makes a network request.

### Records

- B28. Records live in one SQLite file in the Taube home, keyed by the Taube session ID. A record stores the dispatcher, the profile as returned, the effective difficulty, every rung with its eligibility and reasons, the chosen rung and strategy, the version of the selection rule, the profile adapter's type, the model ID the provider returned (or the configured one when it returned none), the number of profile requests and their total duration, the outcome, and the measures. It stores neither the brief nor the response. The acceptance criteria are derived from the brief and can repeat parts of it.
- B29. `taube records` prints `{"records": [...]}` with every record in the selected scope in any outcome, ordered by creation time, newest first. It takes `--dispatcher ID`, `--mine` and `--all` with the meaning they have for `sessions`.
- B30. `sessions prune --apply` deletes the record of a session before it deletes the session's files. A session without a record counts as deleted. If the record cannot be deleted, that session is skipped and reported, and its files stay. If a file deletion fails after the record is gone, a later prune removes the remaining files.

### Decision adapter

- B31. The profile call goes through a decision adapter: it receives an instruction, an input text, a JSON schema and a deadline, and returns the parsed answer, the provider's model ID and the duration.
- B32 (P). This slice ships one adapter, `openai-compatible`. It sends `POST {baseUrl}/chat/completions` with a bearer key from the variable named by `keyEnv` and a `response_format` of type `json_schema` with `strict: true`. The key is never written to the configuration, a record, a receipt, an error message or a log.
- B33 (P). For an auto dispatch, Taube removes the variable named by `keyEnv` from the environment of every adapter process it starts, probe sessions included. A harness that needs the same variable for its own login cannot be used with that `keyEnv`; the documentation says to use a separate variable.

### Documentation

- B34. `docs/cli.md` describes `auto` with the table of B1, the configuration, the inventory option and `records`. It states that with `auto` the brief is sent to the provider of the profile adapter whatever way it was supplied, that the record keeps acceptance criteria derived from the brief, and that the existing turn journal keeps the full prompt as before.

### Experimental status

- B35. The automatic selection is an experimental feature. This covers `auto` as target and as flag value, `surfaces --efforts`, `taube records`, the `auto` configuration, the `auto` object in results and session records, and the record database.
- B36. `taube --help` and `docs/cli.md` mark each of these as experimental and state that they can change incompatibly or be removed in any release, without a migration of configuration or records.

## Out of scope

- Evaluating the work, a judge, and labels (slice 2 of the concept).
- Classifying follow-up messages and linking repairs (slice 3).
- Learning from records, a control share and exploration (slice 4).
- A `cli` adapter, a `jev` adapter and adapters for other decision model providers. They attach to the interface of B31 later.
- Any dependency on spatz, and any change in the spatz repository.
- Prices and a price catalog.
- Granting a permission because the profile says the task needs it.

## Resolved decisions

| Question | Answer | Source | Acceptance impact |
|---|---|---|---|
| Where does the selection logic live? | In Taube, as a new development based on the experience from spatz. No dependency on spatz. | User, 2026-12-02: "ich würde spatz nicht in taube mit übernehmen - das wäre eine neuentwicklung aus meiner sicht. basierend aus den erfahrungen aus spatz" | Taube uses adapter model IDs natively. |
| What does the selection base its choice on? | Learned outcome statistics. | User, 2026-12-02: "Gelernte Statistik" | Slice 1 records every decision so that later slices can learn. |
| Who picks the rung? | A deterministic rule, not a decision model. This replaces the earlier answer "Decision-Model". | User, 2026-12-02: "Ja, Regel", after the two-model research in concept.md | B17, B18. |
| How are model calls attached? | Through a decision adapter interface, so that different providers can serve a step. Auto requires a configured adapter. A weak general model is a valid choice. | User, 2026-12-02 | B31, B6. |
| Does Taube call providers directly? | Yes, with its own API keys. | User, 2026-12-02: "Direkte API-Keys" | B32, B33. |
| Does the selection choose the harness too? | Yes. | User, 2026-12-02 (pipeline description) | B1; the rung carries the target. |
| Is the rough pipeline fixed? | No. The user called it a rough idea and asked for a coherent concept. | User, 2026-12-02: "das war nur eine grobe idee von mir" | The nine criteria agreed earlier are replaced by the profile of B11. |
| What is the stability of the feature? | Experimental. Breaking changes and removal of the feature are possible. | User, 2026-12-02: "dass das nur ein experimantal feature sein wird und das breaking changes oder auch entfernung des features möglich ist" | B35, B36. No compatibility promise for flags, configuration, output fields or stored records. |
| Who evaluates quality? | A small model with a checklist, not an agent in the working directory. | User, 2026-12-02: "Kleines Modell, Prüfliste" | Not in this slice. B11 already extracts the acceptance criteria the checklist will use. |

**Open questions:** None.

### Proposed by the author

The user has not decided these points. They are part of what the approval covers.

| Point | Proposal | Reason |
|---|---|---|
| Slicing | This spec covers slice 1 of the concept. Slices 2 to 4 get their own specs. | Each slice is useful alone. One spec for all four cannot be reviewed as one pull request. |
| Flag shape (B1, B2) | `auto` as target and as value of `--model` and `--effort`, reserved. No separate `--auto` flag. `--effort auto` alone with a fixed target is an error. | The target is positional today. One spelling per meaning, and no guess about what a lone `--effort auto` means. |
| Receipt after selection (B7) | The detach receipt waits for the selection and the profile call. | The receipt names a real target. |
| Inventory age (B8) | 24 hours. | Model lists change rarely; a full probe of Claude took about 11 seconds in the research. |
| Failures (B6, B19) | Fail, no fallback. | Silent substitution hides what ran. The researchers disagreed; one proposed a configurable fallback. |
| Unchecked targets (B15) | A target that was never checked stays eligible. | Otherwise auto cannot work on a fresh installation before `auth check`. |
| Grok and write tasks (B15) | Grok rungs are dropped when the profile needs `write`. | Grok stopped at an edit in the probe and Taube has no edit mode for it. |
| Record only after registration (B6, B27) | A failure before the task session is registered leaves no record. The record is written after registration and before the adapter starts. | A record without a rung has nothing later slices can learn from, and no record can exist without its session. |
| Follow-up runs (B3, B23) | `send` and `compact` turns belong to the record. `resume` and `continue` get no record. | The first share the task session. The second are new runs without a selection; linking them is slice 3. |
| Change measures (B25) | From tool-call diffs, cumulative, not from Git. | Attributable to the session without touching the repository. Shell-made changes are missed. |
| Usage only with fixtures (B26) | No token or cost value without a recorded fixture for that adapter. | The adapters report different fields, units and scopes. |
| First adapter (B32) | `openai-compatible` over Chat Completions with a strict JSON schema. | The user chose direct API keys. Request shape checked against the OpenAI API documentation on 2026-12-02. |
| Key variable (B33) | Removed from every adapter environment of an auto dispatch. | Otherwise the agent of one provider can read the key of another. The cost is that the variable cannot double as a harness login. |

## Execution agreement

**Inherited policy:** no constitution exists on `origin/main`. `AGENTS.md` at `e619c61` settles: pull request against `main`, TypeScript, Bun for install, build and tests, `bun run check` for Biome and TypeScript, conventional PR titles, one patch version per merge prepared by the version workflow.
**New policy answers and permanence:** all rules below apply to this run only. No constitution file is added. Publication as a draft pull request was confirmed by the user on 2026-12-02 ("Ja, Draft-PR"). The other values were proposed by the author and are confirmed by the Spec approval.

| Surface / provider | Model / effort | Status and evidence | Access and isolation |
|---|---|---|---|
| Native subagent / Anthropic | `claude-opus-5-5` / high | Confirmed 2026-12-02: agent transcript reports the model | Fresh context, read and write in the worktree |
| Native subagent / Anthropic | Sonnet and Fable pinned variants | Configured, not run in this change | Fresh context, read and write in the worktree |
| Taube dispatch `codex` / OpenAI | `gpt-6.2-sol` / high | Confirmed 2026-12-02: `selection.confirmed` of two sessions | Fresh ACP session, writes without a permission request |
| Taube dispatch `claude` / Anthropic | `opus` / high | Confirmed unusable for shell work 2026-12-02: `failure.code: permission_required` | Fresh ACP session, edits only with `--accept-edits` |
| Taube dispatch `grok` / xAI | advertised models | Configured: authenticated per cached check of 2026-12-01, not run | Fresh ACP session, stops at edits |

| Rule | Agreed value | Source |
|---|---|---|
| Role bindings and ceiling | Every worker is dispatched through Taube. Implementer: `codex` `gpt-6.2-sol` medium or high; hard tasks `gpt-6.2-astra` high. Task verifier: `codex` `gpt-6.2-sol` high, fresh session, same family as the implementer. Plan reviewer: `claude` `opus` high, read-only. Branch review: comprehension `claude` `opus` high, read-only; correctness and head gates `codex` `gpt-6.2-astra` high. Spec challenger (completed): `codex` `gpt-6.2-sol` high. Ceiling: effort `high`; no Fable. | User, 2026-12-02: "sonnet/opus und gpt-6.2-sol/gpt-6.2-astra, Effort medium bis high nutze taube zum dispatchen", "Variante A" |
| Requested/effective evidence | Taube `selection.confirmed` and `reportedModel`; for native subagents the model in the agent transcript. A self-reported `Model:` line is not evidence. | Proposed, confirmed by Spec approval |
| Ordered fallbacks | A worker that fails to start, authenticate or return gets one unchanged retry. After that a `codex` role moves to the other of `gpt-6.2-sol` and `gpt-6.2-astra` at high; a read-only `claude` role moves to `claude` `sonnet` high. The replacement also gets one unchanged retry, so a role is launched at most four times. `claude` replaces no role that runs commands. If the last launch fails, the terminal failure disposition applies. No launch failure consumes a task attempt. | User, 2026-12-02, "Variante A" |
| Unexpected decisions | Decide and document within the scope of this spec, recorded under "Execution decisions". | Proposed, confirmed by Spec approval; run-only |
| Task attempts / branch cycles | 3 / 3; counters persist. An implementation that the verifier rejects consumes one task attempt. A branch review that returns findings consumes one cycle. | Proposed, confirmed by Spec approval |
| Packet/dispatch recovery bound | A defective task packet gets one repair and consumes no attempt. A second defect in the same packet consumes one attempt. | Proposed, confirmed by Spec approval |
| Terminal failure disposition | When a counter is exhausted or a check cannot be met, the pull request stays a draft, marked incomplete with the unmet checks. If no pull request can be opened or updated, the branch, the artifacts and `pr.md` stay local, the state is reported to the user, and an open gate stays open. | Proposed, confirmed by Spec approval |
| Delivery evidence | Delivery is closed by the verified pull request URL, head commit, target branch and ready state, recorded in `log.md`. | Proposed, confirmed by Spec approval |
| Required human gates | Spec approval only. | Skill default; no constitution rule |
| Publication | Draft pull request on `lorenzh/taube` against `main` before the Spec gate; ready at successful delivery; no merge by the agent. Host mode: live (`gh` authenticated with `repo` scope). | User, 2026-12-02: "Ja, Draft-PR" |
| Publication attempts | 3 per checkpoint. | Proposed, confirmed by Spec approval |
| Commit/push cadence | One commit per completed step; push at each gate and at delivery. | Proposed, confirmed by Spec approval |

## Cold spec challenge

**Reviewer:** requested Taube `codex` / `gpt-6.2-sol` / high; effective `selection.confirmed` `gpt-6.2-sol` / `high`, Taube session `8e53def4`.
**Verdict:** not-ready (first pass, 2026-12-02, on the version before B32 to B36 existed)
**Focused recheck:** used (2026-12-02, Taube session `fccd29d6`, effective `gpt-6.2-sol` / `high`). Verdict: not-ready. Six findings resolved, six partly, two regressions open; four items blocking. The author then changed the spec as listed below. No further recheck is allowed, so these last resolutions are not verified by the challenger.

| Finding | Evidence | Resolution |
|---|---|---|
| F01 blocking: which flags activate auto is not settled | spec B1 to B3 of the first version; `src/cli.ts:164-206` | Flag table in B1; `auto` reserved in B2; `--accept-edits` in B4. |
| F02 blocking: configuration boundary undefined | first version B7, B9 | File, format, required fields and every invalid case in B9. |
| F03 blocking: cold cache, cache identity and probe failure undefined; "before any session" cannot hold | `src/model-discovery.ts:23-108`, `src/adapter.ts:124-131` | Probe session and task session distinguished; cache identity, refresh, override and failure in B8; unchecked authentication in B15. |
| F04 blocking: no complete profile schema, protocol or retry rule | first version B10, B12, B18, B28, B29 | Exact schema with the 17 values in B11; one retry and deadlines in B13; protocol in B32. |
| F05 non-blocking: effective difficulty, strategy label, unused needs, diagnostics | first version B13 to B20 | B12, B14, B17 (`start_substituted`), B16 (all reasons), B21, B28. |
| F06 blocking: rejection cannot reuse today's messages; `rejected` undefined | `src/direct-session.ts:133-147` | Required confirmations and messages in B20; outcomes in B22. |
| F07 blocking: outcomes before registration and detach guarantees open | `src/detach.ts:52-72` | Step order in B5; uniform failure in B6; receipt in B7; record only after selection in B27. |
| F08 blocking: ownership across `send`, `compact`, `resume`, `continue`, prune | `src/session-cli.ts:133-223` | B3, B23, B28 (key), B30. |
| F09 blocking: measures not testable against one result | `src/direct-acp.ts:358-545` | Turn boundary B23; tool-call counting B24; diff counting B25; usage only through fixture-backed mappings with a scope B26. |
| F10 blocking: persistence failure and retention undefined | `src/sessions-prune.ts:249-275` | Write order and failures in B27; `unknown` outcome in B22; `records` envelope and scope in B29; prune order in B30. |
| F11 blocking: data and credential boundaries open | `src/adapter.ts:117-122`, `src/model-discovery.ts:23-34` | Key removed from probes too, with the stated cost, in B33; error text in B13; retained text in B28; input paths and journal in B34. |
| F12 blocking: recovery rules of the execution agreement do not compose | first version of the agreement | Rows for fallbacks, counters, packet repair, terminal disposition and delivery evidence rewritten. |
| F13 blocking: "In one minute" omits the provider transfer and changes promises | first version of the summary | Summary rewritten: provider and key, partial syntax, fail-closed, record lifecycle, token and change limits. |
| F14 non-blocking: baseline needs qualifiers and marks for probe evidence | spec "Current behaviour" | Section split into repository facts and probe evidence; `modeIds` and retained metadata qualified. |

Items left after the focused recheck and the author's resolution:

| Item | Severity | Gap named by the challenger | Resolution by the author (unverified) |
|---|---|---|---|
| F06 | blocking | An authentication error could be both `rejected` and `not_started`; `mode_unavailable` was not classified | B22 now orders outcomes by stage and names both mode codes. |
| F07 | blocking | A registration failure after the record write could leave a record without a session | The record is now written after registration (B5, B27); a failed registration follows B6. |
| F09 | blocking | A delivered prompt without a response had no defined turn end | B23 ends such a turn at the terminal failure with a `null` stop reason. |
| Regression B7, B20, B21 | blocking | `sessions wait` could not show why a selection was rejected | B20 adds `failure.code` `auto_rejected` with a reason to the session record. |
| F03 | non-blocking | Cache identity and a failed effort query | Cache key in B8; reason `effort_unknown` in B15. |
| F04 | non-blocking | Response field and missing or refused content | B13 names the field and treats both as an invalid answer. |
| F10 | non-blocking | Prune retry | B30. |
| F12 | non-blocking | Whether the replacement gets a retry | "Ordered fallbacks" row: at most four launches per role. |
| F13 | non-blocking | Summary promised one call and only a more expensive substitute | Summary corrected. |
| Regression B5, B15 | non-blocking | Wrong reference; `write_unavailable` read as always excluding Claude | B5 and B15.4 corrected. |
| Regression B27, detach | non-blocking | A detached worker cannot deliver a stderr warning | B27: the record shows `unknown`; the warning only in the foreground. |

## Approval

- Gate state: approved
- Presented version: commit `6d5ecf8d5f78978a0995c91173c1e4e5d00735e6`
- Publication evidence: draft https://github.com/lorenzh/taube/pull/14, verified head `3e02718` contains the presented commit, target `main`, draft; attempts 1/3; details in log.md
- Approved by: lorenzh on 2026-12-02: "Spec 6d5ecf8 freigegeben, Variante A, push ok"
- Approved version: `6d5ecf8d5f78978a0995c91173c1e4e5d00735e6`, with the role bindings and fallbacks of variant A chosen in the same answer
- Scope: behaviour, resolved decisions, the points under "Proposed by the author", and the execution agreement. No constitution change.
- Rework rounds: 0

## Amendments after approval

User decisions after approval. The approved version stays `6d5ecf8`; each amendment names what it changes.

### A1 (2026-12-02): `acp` decision adapter

**Source:** User, 2026-12-02: "für das desicion model sollten wir ein unified interface erstellen mit entprechenden adaptern - es gibt desicion models von mehreren anbietern - aber man könnte auch z.b. codex mit gpt luna und structured output nutzen [...] gleiche gilt für claude [...] da könnte man haiku nutzen - das sollte auf jeden fall konifurierbar sein - also ob acp oder ein anderer adapter und wenn z.b. acp genutzt wird müsste man das model noch angeben". Confirmed with "Ja, ergänzen" after the proposal below was presented.

**Changes:** B9 (adapter configuration), B13 (answer and deadline per adapter), B28 (model ID), B32 (no longer the only adapter), B33 (applies to one adapter type), B34 (documentation). The interface of B31 is unchanged. The replaced "Resolved decisions" answer "Does Taube call providers directly?" now reads: directly with an API key, or through a harness, as configured.

**Evidence (measured 2026-12-02, installed Taube, pinned adapters, one small profiling prompt that asks for a JSON object, two runs each through `taube dispatch`):** Codex with `gpt-6-luna` and effort `low` took 8.1 s and 8.4 s. Claude with `haiku` (reported model `claude-haiku-5-5`) took 11.5 s and 12.2 s. All four answers were one valid JSON object without a code fence. No schema enforcement over ACP was found in the pinned Claude adapter; the Codex adapter was not searched. These are observations, not fixtures.

- B37. `auto.adapters.profile.type` is `openai-compatible` (B9, B32) or `acp`. An `acp` adapter has `target` (`codex`, `claude` or `grok`) and `model` as non-empty strings, and an optional `effort` that is a non-empty string or `null`. An absent or `null` effort means Taube sets none and the harness default applies. `baseUrl` and `keyEnv` are not required for `acp` and are ignored. Any other `type`, a missing or blank `target` or `model`, an unknown target or a blank effort fails per B6; the message names the file and the key. The profile target does not have to appear in the ladder.
- B38. The `acp` adapter serves one request with one fresh ACP session on its target, started through the existing adapter resolution in a new empty temporary directory that Taube removes afterwards. Before the prompt, the adapter must confirm the configured model, and the effort when one is configured, by the rule of B20. Taube never requests an edit mode for this session. The prompt holds the instruction, the JSON schema and the input text, and tells the model to answer with one JSON object and to use no tools. The answer is the final assistant message of the turn. Taube accepts a JSON object, with or without one surrounding Markdown code fence, and validates it in code against B11.
- B39. For `acp`, B13 holds with these replacements. An invalid answer is a missing or empty final message, text that is not one JSON object, or an object that does not match B11; it gets one second request in a new session. Each request has its own deadline of 60 seconds from adapter start to the final message; at the deadline Taube cancels the turn and closes the adapter. An adapter that cannot be started, a required authentication, a model or effort that is not confirmed, a permission request, a turn that does not end as completed, a deadline, or a second invalid answer fails per B6 without a further request. The message carries the failure code or error class and never text of the answer.
- B40. A profile session is not a task session. Like the inventory probe it is not registered, appears in no `sessions` output, gets no record of its own and no turn journal. The record of the dispatch (B28) stores the adapter type `acp` and, as model ID, the model the adapter reported for the turn, or the confirmed model ID when it reported none. Request count and total duration are stored as for the other adapter.
- B41. B33 applies only to an `openai-compatible` adapter. With `acp`, Taube changes no environment variable.
- B42. `docs/cli.md` describes both adapter types and their keys. It states that with `acp` the brief is sent to the provider behind the configured harness and model, that the call uses the login of that harness, and that it starts a session of its own before the task session. B35 and B36 cover the adapter.

### A2 (2026-12-02): blocking bar and one extra attempt for task 02

**Source:** User, 2026-12-02: "1", choosing the proposed option after task 02 reached its limit of 3 attempts.

**Changes the execution agreement:** Task 02 gets one extra attempt (4 of 4), a targeted correction of the attempt 3 edits. Its verification resumes the attempt 3 verifier session instead of a fresh one. For tasks 02 to 06: A finding blocks a criterion only if it can occur with a real provider, a real harness adapter, or a peer with one simple fault (an error reply, a malformed reply, a missing field, a timeout, a disconnect, a failed start). A finding that needs two or more independent faults at once, a contrived value no real system sends, or state changing in the middle of an operation is recorded as a `carry` note for the branch review and does not fail the task.

### A3 (2026-12-02): task 02 accepted with two known defects

**Source:** User, 2026-12-02: "1", choosing "accept task 02 with the two known defects" after attempt 4 of 4 was rejected. The verifier verdict stays "not met".

**Changes:** Task 02 is committed and counts as completed for the task order. Known defects, handed to the branch review: (C3/C7) a provider answer with valid content and a non-string `model` field is rejected instead of using the configured model ID (`src/auto/decision.ts` around line 72); (C4) a model switch reply without `currentValue` leaves a stale selector ID, so the next model gets `effort_unknown` (`src/auto/inventory.ts` around line 164). Tasks 03 to 06 are verified by fresh sessions at effort high with the blocking bar of A2.

### A4 (2026-12-02): targeted correction on the last attempt of task 04

**Source:** User, 2026-12-02: "1", choosing a targeted correction over the clean restart the procedure plans for a last attempt.

**Changes:** Attempt 3 of task 04 starts from the attempt 2 edits. Nothing else changes: it is verified by a fresh session at effort high, and an exhausted limit still stops the build for the owner.

## Execution decisions

Agent decisions after approval; the approved version stays `6d5ecf8`.

| Decision | Reason | Impact |
|---|---|---|
| D1 (2026-12-02): outcomes B22 does not name, before the prompt was sent. A signal gives the task session's terminal status `interrupted`. A permission request gives that status with `permission_required`. A protocol mismatch or a non-zero adapter exit gives `not_started`. Any other failure before the prompt that is neither a B20 nor a mode failure gives `not_started`. | Plan review N3: B22 names only adapter start, authentication, B20 and mode failures. `not_started` says nothing about the chosen model, `rejected` stays reserved for the selection. | Task 04 C5. |
