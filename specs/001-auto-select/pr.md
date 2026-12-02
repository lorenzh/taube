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

Full behaviour contract: [spec.md, "Behaviour after the change"](https://github.com/lorenzh/taube/blob/6d5ecf8d5f78978a0995c91173c1e4e5d00735e6/specs/001-auto-select/spec.md#behaviour-after-the-change). Concept for all four slices: [concept.md](https://github.com/lorenzh/taube/blob/6d5ecf8d5f78978a0995c91173c1e4e5d00735e6/specs/001-auto-select/concept.md).

## Status

Pending Spec approval. Presented version: `6d5ecf8d5f78978a0995c91173c1e4e5d00735e6`. Nothing is implemented; this pull request holds only the specification and the concept.

## What changes

Proposed, not approved: an experimental `taube dispatch auto` that selects target, model and effort. One model call at a configured provider profiles the brief; a deterministic rule over a user-defined ladder picks the rung; every such run gets a record with the decision and measures. A dispatch without `auto` stays as it is.

## Tasks

Not started.

## Execution decisions

None.

## Review

Cold spec challenge by `gpt-6.2-sol` (effort high) through Taube: not-ready on the first pass with twelve blocking findings, not-ready on the one focused recheck with four blocking items left. The author resolved those four and seven non-blocking items afterwards; these last resolutions are not verified by the challenger. Details: [spec.md, "Cold spec challenge"](https://github.com/lorenzh/taube/blob/6d5ecf8d5f78978a0995c91173c1e4e5d00735e6/specs/001-auto-select/spec.md#cold-spec-challenge).

## Run it

Pending technical work.
