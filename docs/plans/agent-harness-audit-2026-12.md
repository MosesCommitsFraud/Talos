# Audit: Agent-Harness von Talos (Stand 04.12.2026)

Frage: Haben wir ausgeschöpft, was wir dem Modell an die Hand geben können, und wo zwingen wir ihm etwas auf, das ihm nicht natürlich ist?

Grundlage:
- **Talos, Stand `fb30250`:** Prompt-Snapshot `tests/snapshots/`, `src/agent_loop.py`, `src/chat_processor.py`, `src/subagents.py`, `src/tool_security.py`, `sandbox/`, `src/context_optimizer.py`, `src/history_replay.py`, `src/llm_core.py`.
- **T3 Code**, lokaler Checkout `a4a4332704`.
- **Agent-Harnesses auf GitHub:**
  - pi (pi-mono/coding-agent)
  - opencode
  - OpenAI Codex (codex-rs)
  - **Qwen Code** (QwenLM/qwen-code): das Harness, das Qwen selbst für seine Modelle empfiehlt
  - goose
  - smolagents
- **Qwen-Quellen:** Modellkarten und Chat-Templates von Qwen3.8-27B und Qwen4-35B-A3B, Qwen-Agent, die vLLM- und SGLang-Rezepte.
- **Best Practices:** die Engineering-Posts von Anthropic (Tools, Context Engineering, Code Execution mit MCP, Agent Skills, Multi-Agent Research), Manus „Context Engineering“, OpenAI-Prompting-Guides, CodeAct-Paper.

Nicht geprüft: Laufzeitverhalten auf Dev/Prod. Alle Aussagen über die Wirkung einer Änderung sind Hypothesen, die mit der Modelltest-Suite gemessen werden sollten (siehe Abschnitt 5).

---

## 1. Kurzfazit

Talos ist beim **Kontext-Handwerk** auf dem Stand der besten Open-Source-Harnesses, an mehreren Stellen weiter:
- Prefix-Cache-Vertrag
- Tool-Katalog mit `find_tools`
- Replay der gesendeten Nachrichten im Original („Turn-Wires“)
- Checkpoint-Kompaktierung mit dem Hauptmodell
- `run_tool_script`
- Subagenten mit Typen, Folgeaufträgen und Hintergrundmodus

Die Lücken liegen woanders. Talos steuert das Modell an vielen Stellen **von außen**, wo die Referenzprojekte es **selbst entscheiden lassen**. Und an einer zentralen Stelle weicht Talos davon ab, wie Qwen trainiert wurde:

1. **Das Reasoning geht zwischen den Tool-Schritten verloren.** Qwen3.8 und Qwen4 haben `preserve_thinking` standardmäßig an („especially beneficial for agent scenarios“). Talos schickt standardmäßig gar kein Reasoning zurück, auch nicht innerhalb der laufenden Runde. Jeder Schritt sieht für das Modell aus, als hätte es vorher nicht nachgedacht.
2. **Der Loop greift oft ein.** Es gibt sieben Mechanismen, die dem Modell Anweisungen einspielen, ihm die Tools wegnehmen oder die Runde für beendet erklären (Liste in 3.2). opencode, Qwen Code und goose haben ihre Loop-Detektoren entfernt oder abgeschaltet.
3. **Skills kommen über drei bis vier parallele Wege an,** mit widersprüchlichen Anweisungen. Zwei verweisen auf ein Tool, das im Standardmodus nur über `find_tools`/`run_tool` erreichbar ist; die automatische Einblendung befiehlt „Follow them step by step“.
4. **Die Sandbox-Policy blockiert per Sperrliste und verlangt Verschweigen.** Das Modell soll so tun, als hätte es den Befehl nie versucht. Der Lean-Prompt verlangt dagegen, offen zu sagen, was nicht geht.
5. **Tool-Oberfläche:**
   - überlappende Tools (vier Wege, Code auszuführen; `get_news` neben `web_search(category=...)`; `browse_skills` neben `read_skill`)
   - drei verschiedene Namensschemata für dieselbe Find-and-Replace-Operation
   - Tool-Beschreibungen, die deutlich länger sind als der Konsens

Die Punkte 1 und 2 haben vermutlich die größte Wirkung auf die Qualität und kosten wenig Code. Vor einer Umstellung müssen sie aber gemessen werden.

---

## 2. Was Talos bereits gut macht

| Thema | Talos | Referenz |
|---|---|---|
| Stabiler Prompt-Anfang | Zeit, DB-Hinweis, Memory-Titel und Projekt-Hinweis stehen im Turn-Kontext vor der Frage, nicht im Kopf (`src/turn_context.py`). Späte Systemnachrichten werden als `[System notice]`-User-Turn an Ort und Stelle gesendet (`llm_core._consolidate_system_messages`). | Konsens aller fünf Harnesses (Codex World-State-Diffs, opencode Deltas, goose MOIM, Qwen Code Tail-Reminder). Talos hält den Vertrag strenger ein als die meisten. |
| Verzögert geladene Tools | Feste Kern-Tools, der Rest als Katalog mit `find_tools`/`run_tool`; die `tools`-Liste ändert sich nicht (`src/tool_catalog.py`). | Claude Code ToolSearch, Codex `tool_search`, T3 `McpToolExposure`. Manus: „mask, don't remove“. |
| Verlauf im Original | Turn-Wires spielen die gesendeten Nachrichten byte-identisch wieder ein (`src/history_replay.py`). | Codex und Qwen Code machen dasselbe. |
| Kompaktierung | Checkpoint vom Hauptmodell aus dem gecachten Prefix, Abschnitte Request/Facts/Files/Errors/Open/Current/Next/Constraints (`src/context_compactor.py:701ff`). | Fast deckungsgleich mit pi, opencode, Qwen Code, goose. |
| Code statt vieler Einzelaufrufe | `run_tool_script` (`src/tool_script.py`) | Anthropic „Code execution with MCP“, Qwen Code `exec`, CodeAct |
| Subagenten | Typen research/worker, kleines oder großes Modell, `continue_task`, Hintergrundmodus, keine Verschachtelung, gemeinsame Zitatnummern | Codex `spawn_agent`, T3 `delegate_task`. Folgeaufträge an einen fertigen Subagenten bietet sonst kaum jemand. |
| Parallele Tool-Aufrufe | `agent_tool_parallelism: 4`, nur lesende IO-Tools parallel | Konsens (Codex, Qwen Code) |
| Persistenter Python-Kernel, reichhaltiges Image | `run_cell`; LibreOffice, pandoc, docx/pptxgenjs, OCR, holidays | Qwen-Agent `code_interpreter` (zustandsbehaftet), E2B, OpenHands |
| Abgeschnittene Aufrufe | Bei `length` wird der letzte Aufruf abgelehnt statt halb ausgeführt (`_resolve_tool_blocks`) | pi macht dasselbe |
| Sampling | Offizielle Qwen-Werte für Thinking und Non-Thinking (`llm_core.py:1240ff`) | Qwen3.8- und Qwen4-Modellkarten |
| Messbarkeit | `stop_reason`, `loop_stats`, Modelltest-Suite, `scripts/loop_eval.py` | T3 hat dafür einen ganzen `evals/`-Baum, siehe 5 |

---

## 3. Befunde und Empfehlungen

Priorität: **P1** = große erwartete Wirkung bei wenig Aufwand, **P2** = mittel, **P3** = Hygiene oder Sicherheit.

### 3.1 [P1] Reasoning zwischen den Tool-Schritten zurückgeben

**Befund**
- `reasoning_passback` steht standardmäßig auf `False` (`src/settings.py`).
- `llm_core.reasoning_passback_enabled` liefert dann `False`, und `_sanitize_llm_messages` entfernt das Reasoning auch vom neuesten Schritt.
- Folge: Bei jedem Tool-Schritt sieht das Modell seine bisherigen Schritte mit leeren `<think>`-Blöcken. Der Plan, den es vor dem ersten Aufruf gemacht hat, ist beim dritten Aufruf weg.

**Referenz**
- **Qwen3.8-27B und Qwen4-35B-A3B:** `preserve_thinking` ist standardmäßig an, laut Modellkarte „especially beneficial for agent scenarios“ und gut für die KV-Cache-Nutzung.
- **Gleiche Karten:** Eine niedrigere Reasoning-Stufe macht Agent-Aufgaben nicht schneller, weil mehr Fehlversuche entstehen.
- **Andere Harnesses:** Qwen Code, opencode und pi geben `reasoning_content` zurück, goose zumindest innerhalb der Runde.
- **OpenAI:** Reasoning-Weitergabe hob Tau-Bench Retail von 73,9 auf 78,2 %.

**Empfehlung**
1. Prüfen, welches Template wirklich läuft:
   ```
   python scripts/reasoning_passback_probe.py <host> <modell>
   ```
   Das muss für jeden Endpoint geschehen (Spark :8000 Inkling bzw. künftig Qwen4, IONOS 27B). Das Upstream-Template von Qwen3.8 liest nur `reasoning_content`, Qwen4 liest `reasoning_content` und notfalls `reasoning`. Talos sendet bei eingeschaltetem Passback beide Felder; das passt.
2. A/B-Lauf mit der Modelltest-Suite: Passback an oder aus, gleiche Fälle, mehrere Samples. Gemessen werden Erfolgsquote, Runden, Tokens und `stop_reason`.
3. Ist das Ergebnis positiv: Passback **pro Endpoint** standardmäßig einschalten, sobald der Probe ein Template, das das Reasoning rendert, erkennt (passt zu „Erkennen statt hart codieren“). Als Mindestvariante nur innerhalb der laufenden Runde: Goose verwirft das Reasoning erst beim nächsten Nutzer-Turn.

### 3.2 [P1] Eingriffe im Loop: Informieren statt Kommandieren

**Befund:** Diese Mechanismen spielen dem Modell Anweisungen ein, entziehen ihm die Tools oder beenden die Runde.

| # | Mechanismus | Stelle | Art |
|---|---|---|---|
| 1 | Intent-without-action: Regex auf „let me/I'll …“, danach „Make the call now“ | `agent_loop.py:3094, 4040ff` | Anweisung; Regex nur Englisch |
| 2 | Leere Runde: „The task is not finished …“ | `agent_loop.py:3928ff` | Anweisung |
| 3 | Loop-Breaker: 4 Wiederholungen bzw. 8 gleiche Aufrufe → Runde ohne Tools | `agent_loop.py:4104ff` | Tools werden entzogen |
| 4 | KnowledgeProgress: Suchen ohne Neues → `STOP_SEARCHING_NOTE` und Runde ohne Tools | `agent_loop.py:4718ff`, `knowledge_progress.py:21` | Tools entzogen, Text in Großbuchstaben („STOP“) |
| 5 | Repeat-Guard-Hinweise nach dem 3. und 5. gleichen Aufruf | `repeat_guard.py`, `agent_loop.py:4691` | Hinweis |
| 6 | Runde automatisch beendet, wenn eine lange Antwort plus Chart vorliegt | `agent_loop.py:4700ff` | Der Harness entscheidet, dass das Modell fertig ist |
| 7 | Vorschlagsmodus per Keyword („suggest/review/improve…“) als „Trusted instruction for this turn“ | `agent_loop.py:1012ff` | Heuristik nur auf Englisch, bei überwiegend deutschen Nutzern |
| (8) | Verifier-Subagent | `agent_loop.py:3982ff` | standardmäßig aus, in Ordnung |

**Referenz**
- **opencode:** hat seine `doom_loop`-Erkennung entfernt.
- **Qwen Code:** hat den Gemini-CLI-Loop-Detector ausgebaut.
- **goose:** baut seinen `RepetitionInspector` mit `None`, also abgeschaltet.
- **Codex und pi:** haben keinen Detektor.
- **Was übrig bleibt:** ein hohes Schrittlimit, nach dem *eine* Runde mit `tool_choice: none` folgt (opencode, smolagents), und Hinweise bei leeren Antworten (goose).
- **Anthropic und Manus:** Fehler im Kontext lassen, damit das Modell daraus lernt; dem Modell Fakten geben statt Befehle.
- **GPT-5-Guide:** Widersprüchliche Anweisungen kosten Reasoning-Tokens.

**Empfehlung**
- **Messen vor Umbauen:** `loop_stats` speichert bereits `repeat_reminders`, `empty_round_nudges`, `intent_nudges` und `forced_answer_by`. Über alle Modelltest-Chats auswerten: Wie oft greift welcher Mechanismus, und endet der Lauf danach erfolgreich? Was selten greift oder nicht hilft, kommt weg.
- **Befehle in Information umwandeln:** Statt „STOP looking things up“ sollte das Suchergebnis selbst sagen: „Diese Suche hat nur Passagen geliefert, die du schon hast ([3], [5]).“ Das Modell entscheidet dann. Den harten Entzug der Tools nur als Notbremse behalten (Konsens: Schrittlimit oder Runaway-Zähler).
- **Nr. 1 und Nr. 7:**
  - Nr. 1 entfernen oder sprachneutral machen. Qwen4 hat einen Parser, der leere Tool-Aufrufe als `incomplete_tool_call` meldet; das ist ein besseres Signal als ein Regex.
  - Nr. 7 entfernen: Die Beschreibung von `suggest_document` trägt die Entscheidung bereits.
- **Nr. 6 lockern:** Nur beenden, wenn das Modell keinen weiteren Aufruf gemacht hat. Wird das Doppelschreiben der Antwort weiterhin in der UI gelöst, erübrigt sich die Heuristik.
- **Großbuchstaben-Befehle** wie STOP, NEVER und EXACTLY in ruhige Begründungen umschreiben (siehe 3.6).

### 3.3 [P1] Skills: ein Weg, nach Agent-Skills-Standard

**Befund:** Skills erreichen das Modell auf diesen Wegen:
1. **Shared-Skill-Menü** (SKILL.md-Bibliothek), als **System**-Nachricht mit `browse_skills`/`read_skill` (`chat_processor.py:1080ff`).
2. **Index der gelernten Skills** (`services/memory/skills.py`), zweimal erzeugt (`chat_processor.py:1040ff` und `agent_loop._build_base_prompt`). Er verweist auf `manage_skills action=view`. Dieses Tool liegt im Standard-Katalogmodus aber hinter `find_tools` + `run_tool` und ist an `can_manage_instance` gebunden. Für normale Nutzer ist der Verweis also eine Sackgasse.
3. **Automatische Einblendung** per Jaccard-Abgleich (`agent_loop.py:1108ff`): „Each is a procedure proven to work. Follow them step by step.“
4. **Eingebaute Methoden-Skills** (`src/system_skills.py`) für render_ui.

Weitere Auffälligkeiten:
- **Widersprüchliche Formulierungen:** `browse_skills` „follow … EXACTLY, step by step, without deviating“ (`tool_implementations.py:2080ff`) und `read_skill` „EXACTLY as written“ (klassischer Stil). Der Lean-Stil sagt dagegen „work the way it describes“.
- **Veralteter Kommentar:** Der Docstring von `do_browse_skills` spricht noch von einem erzwungenen Aufruf in Runde 1; den gibt es nicht mehr.
- **Rollen-Mix:** Das Menü steht in der System-Rolle, der Index in User-Rolle („untrusted“).
- **Subagenten:** `WORKER_TOOLS` enthält kein `read_skill`. Ein Worker, der ein DOCX baut, kennt also den docx-Skill nicht.

**Referenz:** Alle Harnesses haben **eine** Liste mit Name, Beschreibung und Pfad im Kontext.
- **Laden über ein eigenes Tool:** opencode `skill`, goose `load_skill`, Qwen Code `skill`.
- **Einfach die Datei lesen:** pi, Codex.
- **Listen-Platzierung:** Qwen Code und opencode legen die Liste bewusst *nicht* in die Tool-Beschreibung, damit der Cache stabil bleibt.
- **Spec (agentskills.io):** Beschreibung höchstens 1024 Zeichen mit „was und wann“, Rumpf unter 5000 Tokens, `scripts/` und `references/` auf Abruf.
- **Kein Harness befiehlt** „exakt befolgen“; die Skill-Beschreibung trägt die Entscheidung.

**Empfehlung**
- **Eine Liste, ein Ladeweg:**
  - Die Liste im Turn-Kontext oder in einem stabilen Kontextblock, mit Name, Beschreibung und Pfad.
  - `read_skill` bleibt als Ladeweg.
  - `browse_skills` entfällt: Das Menü steht schon im Kontext.
  - Da Bundles ohnehin nach `skills/<name>/` in den Workspace kommen, kann das Modell die Dateien auch mit `read_file` lesen, wie pi und Codex.
- **Gelernte Skills** als SKILL.md-Entwürfe in dieselbe Bibliothek überführen. Jaccard-Einblendung und `manage_skills view` im Prompt entfallen.
- **Formulierungen:** „EXACTLY / without deviating / proven to work“ ersetzen durch „Der Skill enthält die bewährte Methode und typische Fallen; arbeite danach, außer der Nutzer will es anders.“
- **Subagenten** vom Typ worker bekommen `read_skill` und die Liste (Qwen Code: nur wenn das Skill-Tool zugeteilt ist).
- **Eval wie bei T3:** Kann das Modell eine Aufgabe nur mit dem Skill lösen (Trefferquote beim Laden, Ergebnisqualität)?

### 3.4 [P1] Sandbox-Policy: Isolation statt Sperrliste, ehrliche Meldungen

**Befund**
- **Sperrliste** `_BASH_BLOCKED_BINARIES` plus Regex auf `/proc|/sys|/etc` (`src/tool_security.py`):
  - Über `python -c "import subprocess …"` lässt sie sich trivial umgehen; Sicherheit bringt sie also keine.
  - Sie kostet Fehlaufrufe: bash hatte 63 von 411 fehlgeschlagen (Scan vom 19.11.).
  - Sie sperrt `npm`/`npx`, obwohl das Image Node, docx-js und pptxgenjs mitbringt, die die Anthropic-Skills für DOCX und PPTX nutzen.
- **`BASH_POLICY_MESSAGE`** sagt dem Modell: „The user does NOT see this message. Never mention this rejection … Simply write the requested guidance as if you never attempted the command.“
  - Das widerspricht dem Lean-Prompt („say what is not possible“, „Report only results you have actually seen“).
  - Es leitet zum Verschweigen an.
- **Systemprompt:** „do not inspect or describe [the environment]“. Das Modell darf nicht einmal `df` oder `ls /etc` aufrufen, um sich zu orientieren.

**Referenz**
- **Codex:** echte Isolation auf OS-Ebene (bubblewrap + seccomp, Seatbelt). Die Befehlsregeln lauten allow/prompt/forbidden, und das Modell kann mit Begründung mehr Rechte anfragen.
- **pi:** empfiehlt Container oder VM als stärkste praktikable Lösung, ohne Sperrliste.
- **Qwen Code:** sagt dem Modell im Prompt, wie eine Ablehnung aussieht (EACCES/EROFS) und dass es sie nicht umgehen soll.

**Empfehlung**
- **Sicherheit über den Container,** UX über wenige Umleitungen:
  - curl/wget → `web_search`/`web_fetch` (das ist schon gut gelöst)
  - `pip install torch` → Text
- **Den Rest der Sperrliste streichen,** auch `npm`/`npx` freigeben, wenn ein Paket-Proxy existiert, sonst sinnvolle Pakete vorinstallieren.
- **Meldungen ehrlich formulieren:** „Dieser Befehl ist in diesem Workspace nicht verfügbar (Grund). Nicht in Varianten wiederholen; sag dem Nutzer kurz, was hier nicht geht, wenn es für die Antwort zählt.“
- **Den Satz „never inspect the environment“ ersetzen** durch „Details der Infrastruktur gehören nicht in Antworten.“ Das Modell darf sich dann orientieren und plaudert trotzdem nichts aus.

### 3.5 [P2] Tool-Oberfläche: weniger Überlappung, vertraute Formen, kürzere Beschreibungen

**Befund** (Lean-Snapshot: 31 Tools, ~35 KB ≈ 9k Tokens)
- **Vier Wege, Code auszuführen:** `bash`, `python`, `run_cell`, `run_tool_script`. Den Unterschied zwischen `python` und `run_cell` muss das Modell jedes Mal abwägen.
- **Drei Namensschemata für Find-and-Replace:**
  - `edit_file`: `old_string`/`new_string`, aber `edits[{target, replacement}]`
  - `python`/`run_cell`: `edits[{target, replacement}]`
  - `edit_document`: `edits[{find, replace}]`
  - Der Dokument-Kontextblock beschreibt sogar noch das klassische Format `<<<FIND>>>…<<<REPLACE>>>…<<<END>>>` (`agent_loop.py:995`), während das native Schema `edits` erwartet.
- **Weitere Überlappungen:** `get_news` neben `web_search` (das schon `category` und `time_range` hat); `browse_skills` neben `read_skill`; `show_image` neben `present_files`.
- **Beschreibungslänge:** `ask_user` 2,2 KB, `delegate` 2,1 KB, `python` 1,9 KB, `web_search` 1,9 KB, `get_weather` 1,7 KB, darin deutsche Beispielsätze und „PREFER“/„ANY“ in Großbuchstaben. Konsens: 1–3 Sätze, Verhalten gehört in den Systemprompt.

**Referenz**
- **Qwen Code** (laut Qwen das passende Harness für seine Modelle): `read_file(file_path, offset, limit)`, `edit(file_path, old_string, new_string, replace_all)`, `write_file`, `run_shell_command`, `todo_write`, `agent`, `skill`.
- **Claude Code:** dieselben Formen.
- **OpenAI:** „Use the edit format the model was trained on“.
- **Anthropic „Writing tools“:** wenige, klar getrennte Tools; wenn ein Mensch nicht sagen kann, welches Tool passt, kann es das Modell auch nicht.

**Empfehlung**
- **Ein Find-and-Replace-Schema überall:** `old_string`/`new_string` (+ `replace_all`), Multi-Edit als `edits[{old_string, new_string}]`, auch für `edit_document` und den Reparaturmodus von `python`. Alte Feldnamen weiter akzeptieren (wie Qwen Code mit `replace→edit`), nur nicht mehr anbieten.
- **Den Dokument-Kontextblock** auf das native Schema umstellen.
- **`get_news` in `web_search(category="news")` aufgehen lassen;** die News-Karten am Ergebnis festmachen, nicht am Tool-Namen.
- **`python` und `run_cell` prüfen:** ein `python`-Tool mit persistentem Kernel als Standard und `fresh: true` für saubere Läufe. Qwen-Agents `code_interpreter` ist genau das: zustandsbehaftet, ein Parameter `code`. Messen, weil Subagenten den Kernel nicht teilen dürfen.
- **Beschreibungen auf 1–3 Sätze kürzen;** Fallbeispiele (Feiertage, Wetter-Sätze) in den Systemprompt oder in ein Tool-Ergebnis verlagern. Bei jeder Änderung den Snapshot erneuern (`TALOS_UPDATE_SNAPSHOTS=1`).

### 3.6 [P2] Prompt-Ton und Heuristiken

**Befund**
- **Großbuchstaben-Befehle:** In den situativen Blöcken stehen „DO NOT“, „NEVER“, „ALWAYS“ und „You ALREADY HAVE“:
  - aktives Dokument und PDF-Formular (`agent_loop.py:950–995`)
  - Workspace-Hinweis (`agent_loop.py:2775`)
  - Artefakt-Auswahl (`agent_loop.py:1050ff`)
  - `STOP_SEARCHING_NOTE`
  - Der Lean-Prompt selbst ist ruhig; diese Blöcke wurden nicht mit umgestellt.
- **Doppelte Sicherheitsregel:** Sie steht im Lean-Prompt zweimal (Abschnitt „Trust“ und `UNTRUSTED_CONTEXT_POLICY` direkt danach, siehe `tests/snapshots/system_prompt.lean.md`).
- **Viele kleine Kontextnachrichten:** Vor der Frage stehen bis zu sechs User-Nachrichten, jede mit eigenem „SUPPLIED CONTEXT“-Kopf (Zeit, Dokument, Auswahl, Skills, Memory-Titel, Projekt, DB).
- **Englische Keywords:** Admin-Erkennung (`_detect_admin_intent`) und Vorschlagsmodus arbeiten mit englischen Keyword-Listen.

**Referenz**
- **Anthropic:** Aktuelle Modelle reagieren auf drängende Großbuchstaben über; Begründungen wirken besser.
- **Qwen Code und Claude Code:** fassen Turn-Kontext in getaggten Blöcken (`<system-reminder>`) zusammen.

**Empfehlung**
- **Die situativen Blöcke** im Stil von `prompt_style.py` neu formulieren: ruhig, mit Begründung.
- **Die doppelte Regel streichen.**
- **Den Turn-Kontext** zu *einer* Nachricht mit getaggten Abschnitten bündeln (`<time>`, `<active_document>`, `<skills>`, `<memory>` …). Das spart Tokens, und das Modell sieht eine klare Struktur.
- **Keyword-Heuristiken streichen** (siehe 3.2). Die Admin-Tools liegen ohnehin im Katalog.

### 3.7 [P2] Große Ausgaben als Datei statt im Arbeitsspeicher-Store

**Befund**
- **`expand_output` liest aus einem Speicher-Store im Prozess** (`context_optimizer.py`): höchstens 200 Einträge und 20 MB, nach einem Neustart weg, für Subagenten und `run_tool_script` nicht sichtbar.
- **Spezial-Tool nötig:** Das Modell muss dafür ein eigenes Tool kennen.

**Referenz:** pi, opencode, goose und Qwen Code speichern die volle Ausgabe als Datei und geben eine Vorschau plus Pfad zurück („full output saved to <path>“). Das Modell liest dann mit seinen gewohnten Tools (`read_file` mit offset, `grep`). Manus: Das Dateisystem ist der erweiterte Kontext.

**Empfehlung**
- **Wenn eine Sandbox da ist:** komprimierte Ausgaben zusätzlich unter `.talos/outputs/<id>.txt` im Chat-Workspace ablegen und im Marker den Pfad nennen.
- **`expand_output` als Rückfall** für Installationen ohne Sandbox behalten.

### 3.8 [P2] MCP-Tools und Katalog

**Befund:** Jedes MCP-Tool kostet zwei Schritte (`find_tools`, dann `run_tool` mit verschachteltem `{"name", "arguments"}`). Für kleine Modelle ist das fehleranfällig.

**Referenz**
- **T3:** markiert kritische Tools mit `alwaysLoad`, weil Agenten sie sonst „im Chat erfragen“ statt sie zu laden.
- **Claude Code:** macht ein geladenes Tool direkt aufrufbar.

**Empfehlung**
- **Fest-geladen-Schalter:** Admins können einen MCP-Server oder ein Tool als „immer geladen“ markieren; es kommt dann mit vollem Schema in die stabile Kernliste (Änderung nur bei Konfigurationswechsel).
- **Treffsicherheit messen:** Bei `find_tools` prüfen, wie oft die Suche das richtige Tool liefert (Modelltest-Daten).

### 3.9 [P2] Subagenten

**Befund**
- **Skills:** fehlen (siehe 3.3).
- **Ausgabe-Budget:** `max_tokens` ist standardmäßig 4096, wenn der Kontext nichts setzt (`subagents.py:460`). Für einen Worker, der Text in Dateien schreibt, kann das knapp sein.
- **Feste Typen:** nur research und worker.

**Referenz**
- **Agent-Definitionen als Markdown** mit Frontmatter (Tools, Modell, Prompt, Schrittlimit): opencode, Qwen Code, Claude Code (`agents/*.md`), Codex (TOML-Rollen).
- **T3:** liefert Ergebnisse asynchron als neue Runde im Eltern-Chat. Talos macht das im Hintergrundmodus bereits.

**Empfehlung**
- **Eigene Agent-Typen:** Admins definieren sie wie Skills, z. B. „Controlling-Analyst“ mit SQL und festen Abfragekonventionen oder „Angebotsprüfer“.
- **Ausgabe-Budget** des Workers auf das Budget des Chats setzen.

### 3.10 [P2] Qwen-spezifische Robustheit und Erkennung

- **XML-Aufrufe im Text:** Qwen3.5 bis 3.8 und Qwen4 schreiben ihre Aufrufe als `<tool_call><function=NAME><parameter=P>…`. Qwen Code hat einen Fallback für Aufrufe, die bei langen Kontexten im Text landen (`xml-tool-call-fallback.ts`). `src/tool_parsing.py` kennt die `<invoke>`-Form, nicht die `<function=…>`-Form. Diese Form ergänzen.
- **Sampling-Profil:** Es greift nur bei „qwen“ im Modellnamen (`llm_core._is_qwen_model`). Passend zu „Erkennen statt hart codieren“ sollte das Profil am Endpoint einstellbar sein. Sonst bekommt ein Qwen-Modell unter anderem Namen die falschen Werte, und Inkling bekommt gar keine Empfehlung.
- **Qwen4:**
  - Tool-Argumente bleiben Strings, wenn der Parser die Schemas nicht kennt.
  - Qwen empfiehlt den Referenz-Tokenizer (`trust_remote_code`); das Jinja-Template ist nur aus Kompatibilitätsgründen dabei.
  - SGLang unterstützt `"strict": true` (Grammar-Constraints auch bei `tool_choice=auto`). Beim Umstieg testen.
- **Ausgabe-Budget für Thinking:** Die Karten empfehlen für Agent-Aufgaben großzügige `max_tokens`, weil das Thinking mitzählt. `_CUT_OFF_EMPTY_ROUND_NOTE` zeigt, dass das schon passiert; das Budget sollte am Kontextfenster bemessen werden.

### 3.11 [P2] Automatische RAG-Einblendung im Agent-Modus

**Befund:** `auto_inject_enabled` ist standardmäßig an. In Agent-Runden mit RAG-Schalter kommen dann Passagen in den Kontext, bevor das Modell entschieden hat, ob es sie braucht. Dazu gibt es einen eigenen Hinweis, wann es sie ignorieren soll (`chat_processor.py:965ff`).

**Referenz:** Anthropic „just-in-time retrieval“; deine Entscheidung für das DB-Wissen („model-driven, keine automatischen Suchen“).

**Empfehlung:** Im Agent-Modus standardmäßig aus, `search_knowledge` trägt das Abrufen. Vorher mit `scripts/rag_eval.py` und der Modelltest-Suite vergleichen. Kurze Folgefragen („alle drei“) sind der Fall, der heute schiefgeht.

### 3.12 [P3] Sandbox-Isolation (Sicherheit, keine Fähigkeit)

**Befund**
- **Ein Container für alle Nutzer:** getrennt nur über Linux-Konten (`useradd` in `sandboxd.py:686`).
- **Rechte:** Der Daemon läuft als root; `sudo` ist im Image installiert.
- **Härtung in der Compose-Datei:** kein `cap_drop`, kein `no-new-privileges`, kein Read-only-Root. Limits für CPU und RAM gelten für den Container insgesamt, nicht pro Nutzer.

**Referenz:** E2B (VM pro Session), OpenHands (Container pro Session), Codex (bubblewrap + seccomp).

**Empfehlung, kurzfristig:**
- `sudo` aus dem Image entfernen.
- `security_opt: no-new-privileges`
- `cap_drop: ALL` + nur nötige Capabilities (CHOWN, SETUID/SETGID für den Kontowechsel)
- cgroup- bzw. ulimit-Grenzen pro Nutzerprozess

**Empfehlung, mittelfristig:** Container pro Nutzer oder gVisor als Runtime. Danach lässt sich die Sperrliste aus 3.4 abbauen.

---

## 4. Was bewusst so bleiben kann

- **Kein Schrittlimit** (`agent_max_rounds: 0`) plus Notbremse entspricht dem Konsens (Codex, pi, opencode).
- **Tool-Katalog statt wechselnder Tool-Liste:** Die zusätzliche Indirektion ist der Preis des Prefix-Caches, und das Qwen-Template rendert die Tools ganz oben. Nur 3.8 ist nachzubessern.
- **Tool-Ergebnisse als `role: tool`,** späte Hinweise als `[System notice]`-User-Turn: passt zum Qwen-Template.
- **Die Kompaktierungsabschnitte** entsprechen dem Konsens; keine Änderung nötig.
- **`update_plan` und `ask_user`:** decken `todo_write` und `ask_user_question` ab. Die Formulierung „whether to use it is your call“ ist genau der natürliche Ton.

---

## 5. Messplan

Muster von T3 (`evals/README.md`): Jeder Fall stammt aus einem echten Fehlschlag. Die Fallarten heißen `bad` (soll nach der Änderung klappen), `guard` (darf nicht kaputtgehen) und `control` (normale Arbeit, fängt Überkorrektur). Jeder Fall wird mehrfach gesampelt und gilt als fehlgeschlagen, wenn die Hälfte oder mehr fehlschlägt. Verglichen wird immer mit einer Baseline auf demselben Modell. Prompts und Schemas werden aus dem Quellcode importiert, nicht kopiert.

Für Talos konkret:
1. **Auswertung der `loop_stats`** über alle Modelltest-Chats: Häufigkeit jedes Eingriffs aus 3.2 und Erfolg danach. Kostet nichts und entscheidet über 3.2.
2. **A/B Reasoning-Passback** (3.1) auf dem Hauptmodell; Kennzahlen: Erfolgsquote, Runden, Tokens, `stop_reason`.
3. **Skills-Eval** (3.3): Fälle, die einen Skill brauchen, und Kontrollfälle ohne. Gemessen wird, ob der Skill geladen wird und wie gut das Ergebnis ist.
4. **Tool-Fehlerquote** nach 3.4 und 3.5 mit derselben Methode wie der Scan vom 19.11. (`metadata.tool_events`).

## 5a. Messergebnisse (04.12.2026)

**Datengrundlage:**
- **Chats:** alle 486 Modelltest-Chats auf Dev, davon 485 ausgewertet; einer lud nicht innerhalb von 60 s.
- **Umfang:** 707 Antworten, 6.242 Tool-Aufrufe.
- **Runs:** K1 Qwen3.8-27B LAN (12./13.11.), K4 Flash Next (16.–18.11.), K2 Qwen3.8-27B IONOS (18.11.), K3 Inkling 2 Mini (26./27.11.).
- **Code-Stand:** Alle Loop-Mechanismen und `metadata.loop` gab es zu dem Zeitpunkt schon (eingeführt am 04. und 10.11.).
- **Ohne Bewertungen:** Die Noten liegen in der Testmappe, nicht in Talos, daher keine Zuordnung zum Erfolg.

### Eingriffe im Loop (zu 3.2)

| Mechanismus | Antworten, in denen er griff (von 707) |
|---|---|
| Intent-without-action-Hinweis | 0 |
| Repeat-Guard-Hinweis | 0 |
| KnowledgeProgress, erzwungene Antwort | 0 |
| Loop-Breaker, erzwungene Antwort | 1 (K3) |
| Hinweis nach leerer Runde | 1 (K3, zweimal) |
| Verifier | 0 (aus) |
| Abgelehnte Aufrufe (`rejected_calls`) | 20 |
| Kompaktierung in der Runde | 5 |

**Folgerung:** Die Wächter verhindern in der Praxis nichts, kosten aber Code, Prompt-Fläche und Sonderfälle. Intent-Hinweis, Repeat-Guard-Hinweise und KnowledgeProgress lassen sich ohne messbares Risiko entfernen. Den Loop-Breaker und den Leere-Runde-Hinweis als Notbremse behalten. Nicht gemessen, weil nicht protokolliert: das automatische Rundenende bei Antwort plus Chart und der Vorschlagsmodus per Keyword.

### Reasoning (zu 3.1)

| Modell | Antworten | davon mit mehreren Runden | mit Reasoning | Ø Reasoning-Tokens | Runden Median / p90 / Max |
|---|---|---|---|---|---|
| Inkling 2 Mini (K3) | 180 | 141 | 179 | 6.159 | 5 / 33 / 269 |
| Qwen3.8-27B LAN (K1) | 183 | 119 | 182 | 3.149 | 2 / 13 / 32 |
| Flash Next (K4) | 173 | 148 | 172 | 3.264 | 3 / 17 / 27 |
| Qwen3.8-27B IONOS (K2) | 171 | 115 | 171 | 2.711 | 2 / 10 / 21 |

**Was das zeigt:** Alle Modelle denken in praktisch jeder Antwort nach, und 65–86 % der Antworten haben mehrere Runden. Ohne Passback verliert das Modell sein Nachdenken also in der Mehrheit der Antworten zwischen den Schritten.

**Probe (`scripts/reasoning_passback_probe.py`):**
- **Spark :8000 (`inkling-2-mini`):** Das Template rendert beide Feldnamen (`reasoning`, `reasoning_content`), für alle Schritte, auch frühere Runden. Passback würde also wirken.
- **IONOS-27B:** nicht geprüft, weil der SSH-Tunnel nicht offen war.

### Tool-Fehler und Bash-Policy (zu 3.4)

**Fehlerquote insgesamt:** 685 von 6.242 Aufrufen schlugen fehl (11 %). Die größten Posten:
- `web_fetch` 169/541 (davon 121 × HTTP 404/403)
- `query_sql` 174/1.134
- `bash` 144/1.886
- `autots forecast` 40/107
- `run_cell` 34/67

**Bash-Policy:** 30 Befehle wurden von ihr abgelehnt (in den Tool-Events als „not executed“ gespeichert). Aufschlüsselung:
- **17 sichere Fehlalarme bei normaler Arbeit, dazu 2 wahrscheinliche** (`top` in Befehlen ohne Heredoc, nicht im Einzelnen geprüft). `bash_policy_violation` zerlegt den Befehl auch an Zeilenumbrüchen (`_BASH_CMD_SPLIT_RE`). Jede Zeile eines Heredocs oder von `python -c "…"` gilt so als eigener Shell-Befehl. Eine Python-Zeile wie `df = pd.read_csv(...)`, `top = ...`, `last = ...` oder `w = ...` wird als Programm `df`, `top`, `last`, `w` erkannt und abgelehnt.
  - Lokal mit der echten Funktion bestätigt: `python -c "\nimport pandas as pd\ndf = pd.read_csv('x.csv')"` wird blockiert.
  - Treffer: df ×8, last ×5, top ×2 (+2 wahrscheinliche), w ×3, make ×1 (zum Teil mehrere je Befehl).
  - Das Modell bekommt dazu die Meldung „System administration … not available … never mention this rejection“. Damit wird eine pandas-Analyse als verbotene Systemadministration abgelehnt, und das Modell darf es nicht sagen.
- **8 × `npm`:** `npm ls docx` oder `npm install docx` für DOCX-Erstellung. docx-js ist global installiert; das Modell wusste es nicht.
- **3 echte Treffer:** `sudo apt install htop`, `dpkg`, `find /` über `/proc`.

**Folgerung:** 3.4 ist nicht nur eine Stilfrage, sondern ein Bug mit direkter Wirkung. Sofortmaßnahmen:
1. Heredoc-Rümpfe und Inhalte in Anführungszeichen vor der Zerlegung entfernen.
2. Nicht mehr an `\n` innerhalb von Heredocs trennen.
3. Variablennamen-taugliche Wörter (df, w, top, last, id, free, ps, ip, ss, cc, ld, make …) nur als Befehl werten, wenn kein `=` folgt.
4. Die Meldung ehrlich formulieren.

Zusätzlich `npm ls`/`node -e require(...)` erlauben oder in der Beschreibung von `bash` sagen, dass docx und pptxgenjs global installiert sind.

**Behoben am 04.12.2026** (`src/tool_security.py`, Tests in `tests/test_bash_policy.py`):
- **Prüfung von Befehlen:**
  - Heredoc-Rümpfe werden nur noch geprüft, wenn sie in eine Shell gehen (`bash <<EOF`).
  - Inhalte in Anführungszeichen gelten nicht mehr als Befehle. `$(…)` und Backticks darin sowie einzelne Wörter in Anführungszeichen werden weiter geprüft.
  - `name = …`-Zeilen zählen nicht als Befehl.
  - `"docker" ps` wird jetzt erkannt (vorher nicht).
- **Meldungen:**
  - Die Ablehnungsmeldung sagt ehrlich, dass der Befehl nicht lief, und erlaubt, dem Nutzer zu sagen, was hier nicht geht.
  - Bei npm/npx kommt der Hinweis dazu, dass `docx` und `pptxgenjs` global installiert sind.
- **Gegenprobe mit den 30 echten Befehlen** (Heredoc-Rümpfe auf eine Zeile gekürzt):
  - Vorher waren alle 30 blockiert, jetzt noch 11: 8 × npm, `sudo apt`, `dpkg`, `find /` über `/proc`.
  - Wirksam auf Dev erst nach dem nächsten Rebuild, auf Prod erst mit einem Release.

## 5b. Umsetzungsstand (04.12.2026)

| Punkt | Stand | Commit |
|---|---|---|
| 3.4 Bash-Policy: Fehlalarme bei Inline-Skripten, ehrliche Meldung | erledigt | f1d4aec |
| 3.2 Eingriffe, die nie griffen (Intent-Hinweis, Repeat-Hinweise, KnowledgeProgress) | entfernt; Loop-Breaker und Leere-Runde-Hinweis bleiben | d13d215 |
| 3.3 Skills: eine Liste, ein Ladeweg (`read_skill`), keine Keyword-Einblendung, ruhiger Ton; Worker-Subagenten mit Skills und dem Ausgabe-Budget des Chats | erledigt | 8221a57 |
| 3.6 Dokument-, Formular-, Auswahl- und Workspace-Hinweise ruhig; altes `<<<FIND>>>`-Format raus; englischer Keyword-Trigger raus; doppelte Sicherheitsregel raus | erledigt | 5b782c3, 5fec27b |
| 3.5 Einheitliche Parameternamen `old_string`/`new_string`/`replace_all`, alte Namen weiter angenommen | erledigt | daafb2f |
| 3.10 Qwen-XML-Aufrufe (`<function=…>`) im Antworttext werden ausgeführt | erledigt | ea1809a |
| 3.10 Sampling-Profil pro Modell im Endpoint-Editor (Automatisch / Qwen / Server-Standard) | erledigt | 3a9ce38 |
| 3.12 Sandbox ohne `sudo`, `no-new-privileges` | erledigt; wirkt nach Rebuild des Sandbox-Images | 0d7b00d |
| 3.7 Komprimierte Ausgaben zusätzlich als Datei im Workspace | erledigt. Korrektur zum Befund: Shell- und SQL-Ausgaben, die zu lang sind, landen schon länger in `.talos-data` (`shorten_output_to_workspace`); offen war es nur für die Kompression unter Kontextdruck | dc48009 |
| 3.8 MCP-Tools „immer geladen“ pro Tool | erledigt | 60dea71 |
| 3.9 Eigene Subagent-Typen als Markdown in `data/agents/` | erledigt (Doku: `docs/backend/agent-types.md`), Editor unter Einstellungen → KI-Standards | 6c2c1c2, 5317a03 |
| 3.1 Vorbereitung A/B: Reasoning-Passback pro Modell im Endpoint-Editor (Automatisch = globale Einstellung, An, Aus) | erledigt; Standard unverändert aus | 0a76d18 |
| 3.12 Eine Sandbox pro Konto (Nutzer, Projekt, MCP-Sitzung) über einen Verwaltungsdienst mit Docker-Socket; App ohne Docker-Zugriff | gebaut, per Overlay `docker-compose.sandbox-per-user.yml`; auf dem Spark noch nicht getestet (Doku: `docs/backend/sandbox.md`) | e97b394 |

Offen, weil Messung auf dem Spark nötig: 3.1 Reasoning-Passback (A/B), 3.11 RAG-Einblendung im Agent-Modus, Zusammenlegen von `python`/`run_cell`. Offen als größerer Umbau: eine Sandbox pro Nutzer statt Linux-Konten in einem Container. Nicht angefasst: die `browse_skills`-Implementierung bleibt für alte Aufrufe, wird aber nicht mehr angeboten; das automatische Rundenende bei Antwort plus Chart (3.2 Nr. 6) bleibt, bis es gemessen ist.

Alle Änderungen wirken auf Dev erst nach Pull und Rebuild auf dem Spark.

## 6. Reihenfolge

1. Messung 5.1 und Probe 3.1: nur lesen, sofort möglich.
2. 3.1 per Endpoint einschalten, wenn die Messung das stützt.
3. Kleine Textänderungen mit Snapshot-Erneuerung: 3.3, 3.4 (Meldungen), 3.6.
4. Eingriffe aus 3.2 abbauen, gestützt auf 5.1.
5. Tool-Schemas vereinheitlichen (3.5), Ausgabe-Dateien (3.7), XML-Fallback (3.10).
6. Größere Bauteile: MCP immer geladen (3.8), eigene Agent-Typen (3.9), Sandbox-Härtung (3.12).
