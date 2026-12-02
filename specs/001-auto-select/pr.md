## In one minute

- **Stand: unvollständig.** Inventar, Auswahl (mit zwei bekannten Mängeln) und Record-Speicher sind auf dem Branch. `dispatch auto` hat nach drei Versuchen das Limit erreicht und ist nicht committet.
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

Full behaviour contract: [spec.md, "Behaviour after the change"](https://github.com/lorenzh/taube/blob/6d5ecf8d5f78978a0995c91173c1e4e5d00735e6/specs/001-auto-select/spec.md#behaviour-after-the-change). Concept for all four slices: [concept.md](https://github.com/lorenzh/taube/blob/6d5ecf8d5f78978a0995c91173c1e4e5d00735e6/specs/001-auto-select/concept.md).

## Status

**Incomplete. Draft, not ready for review or merge.** Spec approved on 2026-12-02 (`6d5ecf8`, execution agreement variant A) and amended by A1 (`acp` decision adapter, confirmed by the owner, not cold-challenged).

## What changes

On this branch: `taube surfaces --models --efforts` and a cached effort inventory (experimental). The rest of the feature is not built.

## Tasks

| Task | State |
|---|---|
| 01 effort inventory | done, verified on attempt 3 (`f36a9d6`) |
| 02 configuration, profile, selection | committed with two known defects accepted by the owner (A3) after 4 rejected attempts |
| 03 record store and `taube records` | done, verified on attempt 1 |
| 04 `dispatch auto` | **incomplete**, 3 of 3 attempts rejected; code not committed, saved as `evidence/task04-attempt3.patch` |
| 05 measures | not started |
| 06 `acp` decision adapter | not started |

## Known defects (task 02, accepted by the owner)

- C3, C7: a provider answer with valid content but a non-string `model` field (`42` in the probe) is retried and rejected instead of using the configured model ID.
- C4: a model switch reply without `currentValue` leaves a stale selector ID, so the next, healthy model gets `effort_unknown`.

`bun run check`, `bun run build` and `bun test` (324 pass, 3 skip, 0 fail) passed on the committed tree. Not checked: live providers and adapters, Windows.

## Unmet checks (task 04, attempt 3, criterion C5)

- A setter reply with a protocol error (`jsonrpc` "1.0", or an error without `message`) is recorded as `rejected`; D1 requires `not_started`.
- A setter reply without an ID leaves the session `running` and the record `selected`; the setup wait has no deadline.
- A permission request during the effort setter records `failed` with `permission_required`; the verifier reads D1 as requiring `interrupted`. D1's wording is ambiguous.

No prompt is sent in any of these cases. `bun run check`, `bun run build` and `bun test` (419 pass, 3 skip, 0 fail) passed on the uncommitted tree.

## Execution decisions

- D1: outcomes of aborts before the prompt that B22 does not name ([spec.md](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/spec.md#execution-decisions)).

## Review

Cold spec challenge and one plan review as recorded in spec.md and plan.md. No branch review: the build is incomplete. Records: [log.md](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/log.md), [task 02](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/tasks/02-selection.md).

## Run it

`bun install && bun run build && node dist/cli.js surfaces --models --efforts`
