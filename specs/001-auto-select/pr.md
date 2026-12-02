## In one minute

- **Stand: unvollständig.** Nur Aufgabe 1 (Inventar der Efforts) ist gebaut. Aufgabe 2 hat das Versuchslimit erreicht; `dispatch auto` gibt es noch nicht.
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
| 02 configuration, profile, selection | **incomplete**, 3 of 3 attempts rejected; code not committed, saved as `evidence/task02-attempt3.patch` |
| 03 record store and `taube records` | not started |
| 04 `dispatch auto` | not started |
| 05 measures | not started |
| 06 `acp` decision adapter | not started |

## Unmet checks (task 02, attempt 3)

- C3, C7: the check for an echoed API key matches the key against field names of the answer. With a key equal to such a name (`failure_cost` in the probe) a valid answer is treated as invalid.
- C4: after a model switch that renames the selector and returns an invalid effort option type, the next model is queried with the old selector ID and a healthy rung gets `effort_unknown`. A model just removed from the selectable list can still be confirmed.

`bun run check`, `bun run build` and `bun test` (316 pass, 3 skip, 0 fail) passed on the uncommitted attempt 3 tree. Not checked: live providers and adapters, Windows.

## Execution decisions

- D1: outcomes of aborts before the prompt that B22 does not name ([spec.md](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/spec.md#execution-decisions)).

## Review

Cold spec challenge and one plan review as recorded in spec.md and plan.md. No branch review: the build is incomplete. Records: [log.md](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/log.md), [task 02](https://github.com/lorenzh/taube/blob/feature/auto-select/specs/001-auto-select/tasks/02-selection.md).

## Run it

`bun install && bun run build && node dist/cli.js surfaces --models --efforts`
