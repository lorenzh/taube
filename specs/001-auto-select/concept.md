# Konzept: automatische Auswahl von Harness, Modell und Effort in Taube

Recherchebericht aus zwei unabhängigen Antworten auf denselben Brief (Claude und GPT). Jeder Widerspruch und jede tragende Einzelquelle wurde nachgeprüft. Stand: 2026-12-02, Taube `e619c61`, spatz `181c355`.

## Frage

Aus der groben Idee (Aufgabe einstufen, Modell wählen lassen, Session starten, im Hintergrund bewerten, Folgenachrichten einordnen) soll ein stimmiges, baubares Konzept werden.

Vorgaben, die jede Lösung halten muss:

- Neuentwicklung in Taube, keine Abhängigkeit von spatz.
- Dispatch über ACP mit dem gepinnten SDK, Node.js 22.13 oder neuer, TypeScript.
- Ein Dispatch ohne Auto verhält sich wie heute.
- Die Rückgabe des Ergebnisses wartet nie auf die Bewertung.
- Modellaufrufe laufen über eine Adapter-Schnittstelle; ein schwaches Allzweckmodell ist ein gültiges Decision-Model.
- Codex, Claude Code und Grok Build sind gleichberechtigt.

## Befunde

- **Taube wirft Messdaten weg, die es schon bekommt.** `PromptResponse.usage`, `usage_update.cost` und alle Tool-Aufrufe kommen über ACP an und werden nicht gespeichert; gelesen werden nur Stop-Grund, Kontextbelegung und bei Claude das Modell — `src/direct-acp.ts:358-405`, `519-534` (A, B).
- **Taube misst das Arbeitsverzeichnis gar nicht.** Kein Git-Stand, kein Diff (A, B).
- **„Turns" heißt in Taube etwas anderes.** Ein Taube-Turn ist ein ACP-Prompt, also die Aufgabe plus jede Folgenachricht. Die Arbeitsschritte, die du meinst, sind Tool-Aufrufe (A).
- **Jedes Harness meldet Verbrauch anders.** Claude liefert Tokens pro Turn und Kosten in USD (Probe: 0,0116 USD). Grok liefert beides nur in `_meta`. Codex liefert Tokens, aber keine Kosten (A; Kostenwert in der Probe-Datei nachgelesen).
- **Efforts pro Modell sind ohne Prompt ermittelbar.** Eine Probe-Session setzt jedes Modell und liest die Effort-Option zurück. Der Spec-Entwurf behauptet das Gegenteil und ist an dieser Stelle falsch (A; siehe Widersprüche).
- **Schreibaufgaben laufen heute nicht überall.** Grok bricht bei einem Edit mit einer Berechtigungsanfrage ab, Claude ebenso ohne `--accept-edits`; Codex schrieb in der Probe ohne Rückfrage (A; Grok-Abbruch in der Probe-Datei nachgelesen).
- **spatz bekam für ein Drittel der Arbeit kein Ergebnis.** 92 Reports auf 139 Vorschläge, alle von Hand gemeldet, kein einziges Test- oder Build-Signal; nur 14 von 92 mit Token-Beleg — `spatz/docs/measurements.md:125-135` (A, B).
- **spatz-Zellen waren zu dünn besetzt.** Nur 4 von 41 Zelle/Paar-Kombinationen erreichten fünf Ergebnisse — `measurements.md:131` (A).
- **Ein Modell als Auswahlinstanz ist keine Evidenz.** Das steht in deinem eigenen spatz-Issue #85: "a model's guess about which model should run a task is not evidence … a wrong guess contaminates cold start" (A; Issue nachgelesen, offen).
- **Kleine Judges erkennen Vollständigkeit, nicht Korrektheit.** Starke LLM-Judges stimmen bei Präferenzaufgaben zu etwa 80 % mit Menschen überein und zeigen Eigenbevorzugung (arXiv:2306.05685); bei harten Korrektheitsfragen liegen sie kaum über Zufall (arXiv:2410.12784) (A, B; Arbeiten nicht selbst nachgelesen).

## Widersprüche und Nachprüfungen

- **Effort-Ermittlung.** Entwurf: vor einer Session nicht ermittelbar. A: per Probe ermittelbar. Geprüft: Probe für Grok und Codex erneut ausgeführt → Efforts je Modell kamen zurück, mit Unterschieden (`grok-4.5` ohne `xhigh`, `gpt-6-luna` ohne `ultra`). A hat recht.
- **Erfolgsnote.** A: Note = (erfüllt + 0,5 × teilweise) / prüfbare Kriterien, Erfolg ab 0,8. B: Erfolg nur mit positivem Beleg für jedes Pflichtkriterium, sonst „unbekannt". Geprüft: `spatz/docs/measurements.md:127` → mit halber Anrechnung erreichte ein Paar 0,821 und damit die Schwelle, binär gezählt nur 0,714. B hat recht; die halbe Anrechnung hat in spatz genau diesen Fehler erzeugt.
- **Codex-Tokens.** A: Codex meldet nur die letzte Anfrage, keine Turn-Summe. B: unklar. Geprüft: `codex-acp/dist/index.js:30838-30844`, `39950` → beide Werte stammen aus `lastTokenUsage`. A hat recht; Codex-Tokens sind Kontextbelegung, kein Verbrauch.
- **CLI-Adapter.** A: sofort ausliefern, isoliert aufgerufen (gemessen 2,7 s und 0,0005 USD statt 9–12 s und 0,25 USD im Standardaufruf). B: erst später, wenn die Abschottung je CLI belegt ist. Geprüft: `claude --help` → alle von A genannten Isolations-Flags existieren. Latenz und Kosten habe ich nicht nachgemessen. Für Claude trägt A's Weg; für Codex und Grok nennt A selbst 17.000 bis 25.000 Eingabe-Tokens pro Aufruf, dort gilt B's Einwand.
- **Fehler bei der Auswahl.** A: konfigurierbar, Abbruch oder Standardstufe mit Markierung. B: immer Abbruch. Keine Quelle entscheidet das; es ist deine Entscheidung.
- **Erfassung der Änderungen.** A: Schnappschuss über temporären Index, schreibt Objekte ins Repo. B: nur in einem sauberen, exklusiven Worktree werten. Nicht experimentell geprüft; offene Frage.

## Optionen

| Option | Kosten | Risiko | Hält die Vorgaben? |
|---|---|---|---|
| Modell wählt (grobe Idee) | drei Aufrufe, etwa 8–15 s vor dem Start | hoch: Wahl nicht wiederholbar, Statistik nicht durchsetzbar, Kaltstart ist Raten | ja |
| Regel wählt, Modell stuft ein und bewertet | ein Aufruf vor dem Start, etwa 3–5 s; mehr Arbeit an Records | mittel: hängt an der Güte der Bewertung, begrenzt durch gestufte Labels | ja |
| Billig anfangen und bei Fehlschlag hochstufen | Wiederholungen verdoppeln die Laufzeit bei Fehlschlägen | hoch, solange der Prüfer ein kleines Modell ist; `dispatch` liefert dann versteckte Wiederholungen | ja |

## Empfehlung

Die zweite Option. Beide Researcher kommen unabhängig darauf, und sie deckt sich mit spatz #85. Hauptrisiko: Die Statistik ist nur so gut wie die Labels, deshalb darf die Bewertung erst nach einer Schattenphase auf die Auswahl wirken.

### Ablauf

| Schritt | Bekommt → liefert | Modell? |
|---|---|---|
| 0 Anfrage lesen | `dispatch auto`, `--model auto`, `--effort auto`, feste Werte → Einschränkungen | nein |
| 1 Inventar | zwischengespeicherte Probe → Modelle und Efforts je Target, Anmeldestatus | nein |
| 2 Profil | Brief → typisiertes Profil | ja, ein Aufruf |
| 3 Zulässigkeit | Profil, Leiter, Inventar → zulässige Stufen | nein |
| 4 Auswahl | Statistik der Zelle, zulässige Stufen, Zufallszahl → Stufe und Strategie | nein |
| 5 Dispatch und Rückgabe | wie heute, plus `auto`-Objekt im Ergebnis | nein |
| 6 Messwerte | Session-Ende → Messwerte je Turn | nein |
| 7 Bewertung | Kriterien, Schlussantwort, Diff → Label | ja, im Hintergrund |
| 8 Folgenachricht | Nachricht, Kriterien → Klasse → Label-Änderung | ja, im Hintergrund |

### Profil (Schritt 2)

Ein Aufruf mit festem Schema statt Zerlegen und anschließendem Bewerten:

- **Art:** Änderung, Untersuchung, Review, Text, Betrieb, Sonstiges. Das ist die Lernachse.
- **Schwierigkeit:** leicht, mittel, schwer nach fester Rubrik, mit Sicherheit; bei geringer Sicherheit eine Stufe höher.
- **Fehlerkosten:** niedrig, mittel, hoch, mit Grund (Sicherheit, Datenintegrität, Geschäftslogik).
- **Bedarf:** Schreibzugriff, Shell, Web.
- **Abnahmekriterien:** höchstens acht, je Pflicht oder optional, je prüfbar an Diff, Antwort oder nur zur Laufzeit.
- **Feiner Aufgabentyp:** die 17 Typen aus spatz, nur gespeichert.

Gelernt wird auf Art × Schwierigkeit, also 18 Zellen. Die neun freien Felder aus dem Entwurf entfallen: In der Probe ordneten zwei Modelle denselben Brief beim Feld „Umfang" verschieden ein.

### Kandidaten und Kostenordnung

- Eine **Leiter** in der Taube-Konfiguration: zwei bis fünf Stufen je Target aus Target, Modell und Effort, in einer gemeinsamen Reihenfolge von billig nach teuer. Die Harness-Wahl ergibt sich aus der Stufe.
- Die Reihenfolge ist deine Aussage über relative Kosten. Taube liefert keinen Preiskatalog.
- Taube prüft jede Stufe gegen das Inventar und bietet einen Befehl, der Modelle und Efforts zum Schreiben der Leiter ausgibt.
- Gemessene Kosten je Erfolg ordnen qualifizierte Stufen später um, wo das Harness Kosten meldet.

### Zulässigkeit (Schritt 3)

Eine Stufe fällt weg, wenn ihr Target nicht angemeldet ist, Modell oder Effort nicht im Inventar steht, ein fester Wert sie ausschließt, oder die Aufgabe Schreibzugriff braucht und das Harness ihn ohne Rückfrage nicht gibt.

### Auswahlregel (Schritt 4)

1. **Hohe Fehlerkosten:** die Referenzstufe. Eine billigere Stufe nur mit mindestens zehn Ergebnissen und einer unteren Schranke von 0,9. Kein Ausprobieren.
2. **Kaltstart:** eine konfigurierte Startstufe je Schwierigkeit, nicht die teuerste.
3. **Normalfall:** unter den Stufen mit mindestens fünf Ergebnissen und Schätzwert ab 0,8 die billigste.
4. **Zu wenig Daten:** Ergebnisse gleicher und höherer Schwierigkeit zusammenlegen.
5. **Kontrolle und Ausprobieren:** ein fester Anteil geht an die Referenzstufe, ein weiterer eine Stufe unter die normale Wahl; nie bei schweren oder kritischen Aufgaben.
6. **Protokoll:** Strategie, Zufallszahl, Regelversion und Datenstand werden gespeichert, damit jede Wahl nachvollziehbar ist.

### Bewertung (Schritt 7)

Ein eigener Hintergrundlauf mit Warteschlange; was liegen bleibt, holt der nächste Taube-Aufruf nach. Labels in dieser Rangfolge:

1. **Ausgeschlossen, kein Modellfehler:** Berechtigung, Anmeldung, Adapterstart, Abbruch durch Nutzer, abgelehnte Auswahl, Fehler der Bewertung selbst.
2. **Harter Modellfehler:** Token- oder Schrittlimit erreicht, Verweigerung, leere Antwort.
3. **Prüfliste:** Ein kleines Modell beantwortet je Kriterium erfüllt, teilweise, nicht erfüllt oder nicht prüfbar, und zusätzlich, ob die Aussagen der Antwort zum Diff passen. Bestanden nur mit Beleg für jedes Pflichtkriterium. Fehlt ein Beleg, ist das Label „unbekannt".
4. **Korrektur per Folgenachricht:** übersteuert die Prüfliste.

Qualität und Aufwand bleiben getrennte Felder. „Unbekannt" zählt nie als Erfolg. Solange die Prüfliste nicht an von dir bestätigten Beispielen gemessen ist, läuft sie im Schattenmodus und beeinflusst keine Auswahl.

### Folgenachrichten (Schritt 8)

| Klasse | Wirkung |
|---|---|
| Korrektur | Der erste Versuch gilt als nicht bestanden, auch nachträglich. Die Reparatur wird als eigener, verknüpfter Versuch geführt und ersetzt ihn nicht. |
| Klärung | Kein Fehlschlag; der Record wird als unterbestimmt markiert und neu bewertet. |
| Weitermachen | Derselbe Versuch, Messwerte laufen weiter. |
| Neue Aufgabe | Label unverändert; spätere Turns zählen nicht in die Messwerte. |

Eine Korrektur, die als neuer Dispatch kommt, lässt sich mit einem Verweis auf die frühere Session verknüpfen.

### Decision-Adapter

Eine Schnittstelle mit drei Aufgaben: Profil, Bewertung, Einordnung. Jeder Aufruf bekommt Anweisung, Text, Schema und Frist und liefert eine schemageprüfte Antwort mit Modellkennung und Dauer. Zuerst zwei Adapter: OpenAI-kompatible APIs mit Key, und `acp`, der den Aufruf über ein Harness mit konfiguriertem Modell schickt und keinen Key braucht (nachträglich am 2026-12-02 ergänzt, Spec A1; gemessen 8 s mit Codex `gpt-6-luna`, 12 s mit Claude `haiku`). Die isoliert aufgerufene Claude-CLI bleibt eine spätere Option. Jev kann später die geschlossenen Fragen übernehmen; die freie Kriterienliste braucht ein generatives Modell.

### Records und Datenschutz

Eine lokale SQLite-Datei im Taube-Home über `node:sqlite`, das Taube schon nutzt: Entscheidungen, Messwerte je Turn, Labels als fortlaufende Revisionen, Folgenachrichten-Klassen, Inventar. Briefe und Antworten bleiben im vorhandenen Turn-Journal.

Den Rechner verlassen: der Brief beim Profil, Kriterien, Schlussantwort und Diff bei der Bewertung, die Folgenachricht bei der Einordnung. Die Auswahl selbst läuft lokal. Das Teilen von Diffs und Folgenachrichten sollte je Adapter einzeln freizugeben sein.

### Lieferreihenfolge

1. Inventar mit Efforts, Leiter, `dispatch auto` mit Profil und Startstufe, Entscheidungs- und Mess-Records.
2. Hintergrund-Bewertung im Schattenmodus mit Warteschlange.
3. Einordnung von Folgenachrichten und Verknüpfung von Reparaturen.
4. Lernende Auswahl mit Kontrollanteil und Ausprobieren, sobald die Bewertung gemessen ist.

## Offene Fragen

- Bleibt es bei „ein Decision-Model wählt", oder übernimmst du die Regel? Beide Researcher und spatz #85 sprechen für die Regel.
- Soll ein Fehler beim Profil den Dispatch abbrechen oder auf eine Standardstufe mit Markierung ausweichen?
- Wie groß dürfen Kontrollanteil und Ausprobieren sein? Der Kontrollanteil kostet bewusst teurere Läufe.
- Darf die Bewertung beim selben Anbieter laufen wie die Session (kein neuer Dritter sieht Code, dafür Eigenbevorzugung)?
- Darf Taube für die Änderungsmessung Objekte ins Repo schreiben, oder nur in sauberen Worktrees messen?
- Bleibt Grok von Schreibaufgaben ausgeschlossen, bis Taube dort einen Edit-Modus hat?
- Wer bestätigt die ersten Beispiele, an denen die Prüfliste gemessen wird?
- Nicht geprüft: ob ACP-Shell-Aufrufe Exit-Codes liefern, aus denen Test- und Build-Signale entstehen könnten.

## Modelle

- Researcher A: `claude-opus-5-5`, Effort `high` (laut Agent-Transkript). Lief als Subagent, weil der Taube-Dispatch an Claude nach sechs Sekunden mit `permission_required` abbrach.
- Researcher B: `gpt-6.2-sol`, Effort `high` (von Taube als `selection.confirmed` gemeldet). B selbst nannte nur „GPT-6".
- Synthese: `claude-fable-5-2`.
