# Plan: Plugins aus GitHub-Repos

Status: Entwurf, noch nichts umgesetzt · Format: [Agent Plugins 1.1](https://agent-plugins.org/specification)

## 1. Ziel

Ein Admin trägt die Adresse eines GitHub-Repos ein. Talos findet darin die Plugins und installiert sie nach Bestätigung.

- **Offener Standard statt eigenes Format.** Agent Plugins bündelt Skills, MCP-Server und Hooks. Dasselbe Plugin läuft auch in anderen Programmen, die ihn unterstützen.
- Talos kennt kein einzelnes Plugin. Im Code stehen weder Namen noch Sonderfälle.
- Ein Repo darf ein Monorepo mit mehreren Plugins sein.
- Skills und MCP-Server kann Talos schon. Neu sind Finden, Installieren, Verwalten und der Betrieb in eigenen Containern.
- **Alles Besondere kommt aus dem Repo des Plugins**, auch das Container-Image. Talos stellt nur die Grundlage.

Vorerst nicht dabei: Hooks (der Standard erlaubt, sie auszulassen), private Repos, automatische Updates, eigene Seiten von Plugins.

## 2. Ablauf für den Admin

1. **Admin › Plugins › Repo hinzufügen**, dann `https://github.com/<besitzer>/<repo>` eintragen.
2. Talos zeigt die gefundenen Plugins mit Version, Skills, MCP-Servern und dem genauen Startbefehl.
3. Der Admin bestätigt und trägt die Umgebungsvariablen ein, die der Startbefehl nennt.
4. Talos übernimmt die Skills, startet jeden MCP-Server mit Container-Image in einem eigenen Container und zeigt Status und Werkzeuge.

## 3. Plugins im Repo finden

Der Standard regelt den Aufbau eines Plugins, aber nicht, wo es in einem Repo liegt. Talos sucht in dieser Reihenfolge:

1. `.agents/plugins/marketplace.json`: Einträge mit `"source": "local"` und Pfad im selben Repo. Diesen Katalog benutzt z. B. Codex.
2. `plugin.json` im Hauptordner: Das ganze Repo ist ein Plugin.

Andere Quellen im Katalog zeigt Talos als „nicht unterstützt“ an. Unbekannte Felder ignoriert es.

```text
.agents/plugins/marketplace.json
plugins/beispiel/
  plugin.json      Pflicht: Name, Version, Beschreibung
  mcp.json         optional: MCP-Server
  skills/          optional: Skills mit SKILL.md
  assets/icon.png  optional
```

## 4. Was in Talos zu ändern ist

| Stelle | Änderung |
|---|---|
| `src/plugins.py` (neu) | Repo als Archiv laden, Katalog und Manifeste nach Standard prüfen, entpacken, aktualisieren, entfernen |
| `routes/plugin_routes.py` (neu), in `app.py` eingebunden | Repos, Installation, Status, Einstellungen; alles mit `require_admin` |
| `core/database.py` | Tabellen für Repos und Plugins; `McpServer` bekommt einen Verweis auf sein Plugin. `env` ist heute unverschlüsselt und muss `EncryptedText` werden, samt Migration |
| `src/mcp_manager.py` | Startbefehl relativ zum Plugin-Ordner, `cwd`, `PLUGIN_ROOT` und `PLUGIN_DATA`; außerdem Neustart, siehe 4.1 |
| `plugin_runner/` (neu) | Kleiner Dienst mit Docker-Socket, der Plugin-Container startet, siehe 4.3. Vorbild ist `sandbox/manager.py` |
| `docker-compose.plugins.yml` (neu) | Schaltet diesen Dienst zu, mit eigenem Schlüssel und internem Netz |
| `.github/workflows/ci.yml` | Image des Dienstes bauen und testen |
| `routes/mcp_routes.py` | MCP-Server eines Plugins gehören dem Plugin und lassen sich dort nicht einzeln löschen; Freigabe pro Werkzeug, siehe 4.2 |
| `services/memory/skills.py` | Skills eines Plugins laden, als solche kennzeichnen, beim Entfernen mit löschen |
| `web/src/components/settings/PluginsPanel.tsx` (neu) | Repo eintragen, Plugins ansehen, installieren, einstellen |
| `SettingsDialog.tsx`, `AdminShell.tsx`, `adminSearchIndex.ts`, `i18n/de.ts`, `i18n/en.ts` | Seite „Plugins“ einhängen, suchbar machen, Texte |
| `docs/backend/plugins.md` (neu), `mkdocs.yml` | Anleitung |

Der Plugin-Ordner liegt unter `data/plugins/<id>/<version>`, die Daten des Plugins getrennt davon unter `data/plugin-data/<id>`. Updates lassen die Daten stehen.

### 4.1 Dauerhaft laufende MCP-Server

Manche Plugins leisten auch ohne Chat etwas und müssen durchgehend laufen. Talos hält stdio-Server schon offen, solange es läuft. `_hold` in `src/mcp_manager.py` wartet dabei aber nur auf das Stoppsignal. Stürzt der Prozess ab, bleibt er vermutlich als „verbunden“ stehen. Nötig sind:

- Absturz erkennen und mit wachsendem Abstand neu starten.
- Ausgaben des Prozesses begrenzt mitschreiben und dem Admin zeigen.
- Beim Start von Talos alle eingeschalteten Plugins starten.

### 4.2 Freigabe pro Werkzeug

Heute lässt sich ein MCP-Werkzeug nur ganz abschalten (`disabled_tools`). Plugins brauchen eine dritte Stufe:

| Stufe | Wirkung |
|---|---|
| Im Chat | Das Modell darf es für alle Nutzer verwenden |
| Nur Admin | Nicht im Chat; ein Admin führt es auf der Plugin-Seite aus |
| Aus | Nicht verfügbar |

Neue Plugin-Werkzeuge beginnen auf „Nur Admin“. Das Formular dafür entsteht aus dem Eingabeschema des Werkzeugs. Ergebnisse erscheinen als Text zum Kopieren und auf Wunsch als QR-Code.

### 4.3 Eigene Container

Viele MCP-Server geben als Startbefehl `docker run` an. Talos führt ihn nicht wörtlich aus, sondern liest ihn und lässt `plugin_runner` den Container bauen. So bleibt das Plugin im offenen Standard, und Talos braucht kein eigenes Feld dafür.

```json
{
  "type": "stdio",
  "command": "docker",
  "args": ["run", "-i", "--rm", "-v", "beispiel:/data", "-e", "API_URL", "-e", "API_KEY", "ghcr.io/besitzer/beispiel:1.0.0", "mcp"]
}
```

| Angabe | Was Talos daraus macht |
|---|---|
| `-i`, `--rm` | Erlaubt, ohne weitere Wirkung |
| `-v name:/pfad` | Eigenes Volume für dieses Plugin; Host-Ordner werden abgelehnt |
| `-e NAME` | Eingabefeld für den Admin, verschlüsselt gespeichert |
| Image | Beim Installieren auf einen Digest festgelegt |
| Alles andere, etwa `--privileged`, `--network`, `-p` | Installation wird mit Meldung abgelehnt |

- Der Container läuft unabhängig von Chats und Neustarts von Talos weiter. `plugin_runner` startet ihn nach einem Absturz neu.
- Er hält die stdio-Verbindung und bietet Talos den Server im internen Netz als Streamable HTTP an, geschützt durch einen Schlüssel.
- Grenzen: keine Rechte (`cap_drop: ALL`, `no-new-privileges`), schreibgeschütztes Dateisystem außer dem Volume, feste Obergrenzen für RAM, CPU und Prozesse, keine eingehenden Ports, kein Zugriff auf Daten oder Dienste von Talos.
- Ausgehende Verbindungen sind erlaubt, damit ein Plugin externe Dienste und den eigenen KI-Server erreicht. Damit ist auch das lokale Netz offen; einschränken kann es nur die Firewall des Hosts. Die Installation weist darauf hin.

## 5. Sicherheit

- **Fremder Code:** Ein stdio-Server **ohne** Container-Image läuft im Talos-Container mit den Rechten von Talos und erreicht dessen Daten und Netz. Das gilt schon heute für von Hand eingetragene Server. Talos sagt es vor der Installation deutlich.
- **Standard ist getrennt:** Server mit Image bekommen einen eigenen Container (4.3). Andere muss der Admin einzeln und mit Warnung erlauben.
- **Docker-Socket:** Den hat nur `plugin_runner`. Er prüft jede Angabe selbst und nimmt keine freien Docker-Optionen an.
- **Herkunft:** Nur `https://github.com`. Talos merkt sich den Commit und lädt genau diesen. Größe, Dateizahl und Zeit sind begrenzt; Pfade und Symlinks dürfen den Plugin-Ordner nicht verlassen.
- **Nachgeladene Pakete:** Ein Befehl wie `npx paket` lädt Code, den der Commit nicht festlegt. Talos warnt, wenn keine genaue Version angegeben ist.
- **Umgebung:** Plugins bekommen keine Variablen von Talos, nur eine Grundausstattung und die eingetragenen Werte.
- **Skills** können das Modell beeinflussen. Der Admin kann ihren Text vor der Installation lesen.

## 6. Updates und Entfernen

- Talos zeigt neue Versionen an, installiert aber nie von selbst.
- Vor dem Update zeigt es geänderte Befehle, Werkzeuge und Skills.
- Neue Werkzeuge beginnen wieder auf „Nur Admin“.
- Beim Entfernen verschwinden Skills, Server und Zugangsdaten. Ob die Daten des Plugins bleiben, entscheidet der Admin.

## 7. Schritte

- [ ] **Schritt 1:** Katalog und Manifeste lesen und prüfen; Tests mit Monorepo, falschen Pfaden, Symlinks und zu großen Archiven
- [ ] **Schritt 2:** Skills und MCP-Server installieren und entfernen; Umgebungsvariablen verschlüsseln
- [ ] **Schritt 3:** `plugin_runner` für eigene Container; Tests, dass unerlaubte Optionen abgelehnt werden
- [ ] **Schritt 4:** Neustart nach Absturz und Freigabe pro Werkzeug
- [ ] **Schritt 5:** Admin-Seite und Anleitung

**Fertig, wenn** ein Plugin mit Skill und MCP-Server im eigenen Container aus einem fremden Monorepo allein über die GitHub-Adresse installiert, eingestellt, aktualisiert und restlos entfernt werden kann.
