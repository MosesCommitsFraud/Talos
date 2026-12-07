# Modelltest

Talos hat eine eigene Modelltest-Suite: **Admin-Menü → Modelltests**. Der Server stellt
die Fragen des Katalogs nacheinander an ein Modell, Claude bewertet jede Antwort und
schreibt am Ende eine Gesamtbewertung mit Vergleich zu früheren Testläufen. Der Browser
kann dabei geschlossen sein, ein VPN braucht es nicht. Code: `src/modeltest/`,
`routes/modeltest_routes.py`, `web/src/components/modeltest/`.

Die Dateien in diesem Ordner sind der frühere Weg (Browser-Harness, Bewertung von Hand);
er steht unten als Notlösung.

## Suite in Talos

1. **Claude anmelden** (Tab „Einstellungen“, einmalig). „Mit Claude anmelden“ zeigt einen
   Link. Im eigenen Browser öffnen, mit dem Konto anmelden, das die Tests nutzen soll
   (Firmenaccount), den angezeigten Code in Talos einfügen. Talos führt dafür im Container
   `claude auth login --claudeai` aus; die CLI legt die Anmeldung in
   `data/modeltest/claude/.credentials.json` ab (Rechte 600) und erneuert sie selbst. Die
   Karte zeigt danach Konto (E-Mail verschwommen, Klick zeigt sie), Plan, Organisation und
   Ablaufdatum. „Verbindung testen“ prüft die Anmeldung.
   - Ersatzweg per SSH, wenn die Anmeldung in der Oberfläche hakt:

     ```bash
     docker exec -it talos sh -c '"$(python -c "from src.modeltest.claude_auth import cli_path; print(cli_path())")" setup-token'
     ```

     Das ausgegebene Token (`sk-ant-oat…`) unter „Stattdessen ein Token einfügen“ speichern
     (verschlüsselt in `data/modeltest/claude_token.enc`). Ein solches Token darf nur
     Anfragen stellen, Konto und Plan bleiben dann unbekannt. Ein gespeichertes Token hat
     Vorrang vor der Anmeldung; eine neue Anmeldung in Talos löscht es.
   - Die Claude-Code-CLI kommt mit dem Python-Paket `claude-agent-sdk`. Die Karte zeigt ihre
     Version und prüft auf `downloads.claude.ai`, ob es eine neuere gibt. „Aktualisieren“
     lädt die neueste Version nach `data/modeltest/cli/` (ca. 400 MB, SHA-256 gegen das
     Release-Manifest geprüft) und nutzt sie ab dann; „Mitgelieferte Version nutzen“ geht
     zurück. Der Container muss `api.anthropic.com`, `claude.ai` und für Updates
     `downloads.claude.ai` erreichen.
   - Hinweis: Laut Anthropic-Doku dürfen auf Claude Code aufbauende Produkte ohne Freigabe
     kein claude.ai-Abo nutzen. Die Nutzung hier ist Entscheidung des Betreibers. Jede
     Bewertung zählt gegen das Abo-Kontingent (bei 73 Fragen × 3 Läufen 219 Bewertungen
     plus die Gesamtbewertung). Ist das Limit erreicht, pausiert die Bewertung bis zur
     Rückstellzeit (höchstens „Max. Wartezeit bei Abo-Limit“), die Fragen laufen weiter.
2. **Katalog** (Tab „Katalog“). „Mappe importieren“ liest die Testmappe (Blätter „Fragen
   Allgemein/SQL/RAG/Skills/MCP-MAF“, Kopfzeile = Zeile mit „Frage-ID“ in Spalte A).
   „Katalog ersetzen“ löscht dabei Fragen, die nicht in der Mappe stehen. Jede Frage lässt
   sich bearbeiten: Text, Folgefragen, Schalter, Anhänge, erwartete Tools und Ergebnis,
   Bewertungsart und alle weiteren Spalten der Mappe (Referenz-SQL, Toleranz, erwartete
   Quelle …) als „Feld: Wert“-Zeilen. Die Fragen liegen nur in der Datenbank, nicht im Git.
3. **Testlauf starten** (Tab „Testläufe“ → „Neuer Testlauf“). Konfig-ID (z. B. K5),
   Endpoint und Modell, Kategorien, bei Bedarf eigene Zeitlimits. Nur ein Testlauf
   gleichzeitig. Die Ansicht zeigt live die aktuelle Frage und den Lauf, jede Antwort mit
   Metriken, Tool-Aufrufen und Claudes Bewertung samt Begründung. „Stoppen“ bricht den
   laufenden Turn ab; die Ergebnisse bleiben. Nach einem Neustart von Talos macht der
   Testlauf selbst weiter (der unterbrochene Lauf wird neu gestellt).
4. **Ergebnis.** Excel (Blätter Ergebnisse im Spaltenlayout der Mappe, Zusammenfassung,
   Setup, Antworten) oder CSV herunterladen. Tab „Vergleich“ stellt mehrere Testläufe
   nebeneinander, je Kategorie und je Frage.

Was die Suite selbst erledigt (siehe Fallstricke unten): Die Fragen laufen als eigener
technischer Nutzer `modelltest`, dessen Memory vor jeder Frage geleert wird. Beim Start
wird das Setup festgehalten (Schrittlimit, Prompt-Stil, abgeschaltete Tools und Skills)
und vor jeder Frage verglichen; Abweichungen stehen am Ergebnis. `rounds_exhausted` wird
vermerkt und von Claude nicht als Modellfehler gewertet.

**Zeitlimits** (Tab „Einstellungen“, beim Start je Testlauf änderbar): Läufe je Frage,
max. Dauer je Turn und je Frage, max. Gesamtdauer, Pausen zwischen Turns und Fragen
(gegen SearXNG-Drosselung), Timeout je Bewertung, max. Wartezeit bei Abo-Limit.

## Browser-Harness (Notlösung)

Der frühere Weg: Die Fragen aus `plan.json` laufen im Browser-Tab, bewertet wird von Hand,
eingetragen per Skript. Damit wurden K1, K2 und K4 getestet.

| Datei | Wozu |
|---|---|
| `plan.json` | Die Fragen mit Folgefragen und Schaltern (Wissen, DB, Web, Deep Research, Anhang) |
| `harness.js` | Läuft im Browser-Tab von Talos, stellt die Fragen und sammelt die Metriken |
| `write_results.py` | Hängt die Läufe in der Excel-Mappe an |

### Ablauf

1. **Vorbereiten.** In Talos als Admin anmelden. Alle Bibliotheks-Skills einschalten. Das
   Memory des Testnutzers leeren (siehe Fallstricke). Das Skript hält beim Start selbst
   fest, womit getestet wird: Schrittlimit (`agent_max_rounds`), Prompt-Stil,
   abgeschaltete Skills und Tools, Memory-Einträge. `MT.setupNote()` gibt das als eine
   Zeile für das Blatt „Konfigurationen“ aus, `MT.status()` zeigt es mit an. Dort
   nachsehen, bevor die Läufe lange laufen.
2. **Starten.** In der Konsole des Talos-Tabs `harness.js` ausführen, dann:

   ```js
   MT.loadPlan(/* Inhalt von plan.json */)
   MT.start({ ep: '<Endpoint-ID>', model: '<Modellname>', tag: 'K3' })
   ```

   Je Frage und Lauf entsteht ein Chat „Modelltest K3 ALG-01 L1“. `MT.status()` zeigt den
   Stand. Nach einem Neuladen der Seite die Datei erneut ausführen und `MT.start` mit
   denselben Angaben aufrufen: Fertige Läufe werden übersprungen.
3. **Bewerten.** `await MT.batch(10)` gibt je Lauf Fragen, Tool-Aufrufe und Antworten aus,
   dazu den Grund, wenn ein Turn nicht normal endete. Die Bewertung von Hand in eine
   JSON-Datei schreiben und die Läufe mit `MT.graded([...])` abhaken:

   ```json
   { "ALG-01|1": { "U": "nein", "V": "ja", "W": "ja", "X": 0, "AB": 5, "AC": "nein",
                   "AD": "n.a.", "AG": 5, "AH": "Korrekt, 3 Sätze, kein Tool." } }
   ```

   Die Schlüssel sind die Spaltenbuchstaben des Blatts „Ergebnisse“.
4. **Eintragen.** Die Ausgabe von `MT.exportLines()` in eine Textdatei legen, Excel
   schließen, die Mappe sichern und dann:

   ```bash
   python write_results.py Talos_Modelltest.xlsx lines.txt grades.json K3 Moritz
   ```

   Braucht `openpyxl`. Das Skript hängt unten an und bricht ab, wenn es dieselben Läufe
   dieser Konfiguration schon gibt.

### Fallstricke aus den bisherigen Läufen

- **Schrittlimit.** Ist in Talos ein Schrittlimit gesetzt (auf dem Dev-System 20), endet
  ein Turn dort mit `rounds_exhausted`, ohne Abschlussantwort und oft ohne Dateiübergabe.
  In der Oberfläche steht dann „Weiter“, das Testskript drückt das nicht. Das traf 15 von
  351 Läufen und sieht in der Antwort wie ein Abbruch des Modells aus. `MT.batch` und
  `write_results.py` weisen es deshalb aus.
- **Memory.** Die Modelle legen während der Läufe Einträge im Nutzer-Memory an, und
  spätere Antworten richten sich danach. Vor jedem Test leeren, danach wieder. Das Skript
  vermerkt je Lauf, welchen Eintrag er angelegt hat („Memory neu: …“).
- **Setup ändert sich mitten im Test.** Beim K4-Test wurden zwei Skills nach einer Stunde
  abgeschaltet; die Läufe danach konnten sie nicht laden und wurden als „Skill nicht
  gelesen“ bewertet. Das Skript vergleicht deshalb vor jedem Lauf mit dem Stand beim
  Start und vermerkt Abweichungen („seit Teststart: Skill ausgeschaltet: …“). Die
  Vermerke stehen im Log, in `MT.exportLines()` und landen in der Bemerkung der Mappe.
  Ein solcher Lauf ist für die betroffene Frage nicht zu bewerten.
- **Lange Läufe.** Recherchen mit Hilfsagenten brauchen je Runde bis zu 25 Minuten; das
  ist Arbeit, kein Hängen. Shell und Python lagen in 616 Runden nie über 104 Sekunden.
  Abbrechen geht mit `fetch('/api/chat/stop/<Chat-ID>', { method: 'POST' })`, das Skript
  macht dann mit der Folgefrage weiter. Im Ergebnis vermerken.
- **Websuche.** Viele Suchen kurz hintereinander lassen SearXNG bei einzelnen Suchmaschinen
  auflaufen. Läufe mit Websuche von solchen Tagen sind nur eingeschränkt vergleichbar.
- **Neustart von Talos.** Das Skript wartet auf die Anmeldung und macht danach weiter. Der
  Stand liegt im `localStorage` des Tabs. Geht der verloren, lassen sich die Chats über
  ihren Namen wiederfinden (`/api/sessions`).
- **Nicht geprüft wird, was man nur sieht.** Diagramme, Karten und Mini-Apps sind anhand
  von Tool-Aufrufen und Antworttext bewertet, nicht am Bildschirm.
