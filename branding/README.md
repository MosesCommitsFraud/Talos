# Branding-Profile

Der Code bleibt Talos; welches Profil eine Instanz zeigt, entscheidet
`TALOS_BRAND=<ordner>` in der `.env`. Ohne Angabe gilt `talos` – außer unter
`branding/` liegt genau ein Profil, dann gilt dieses.

```
branding/<profil>/
  brand.json        {"name": "..."}  → Tab-Titel, Sidebar, UI-Texte, System-Prompt
  logo-small.svg    quadratisch      → Favicon, Chat-Marker, Startseite
  logo-large.svg    breit            → Login-Screen, Sidebar-Kopf (statt Schriftzug)
```

`brand.json` kann außer dem Namen Standardwerte der Instanz setzen, alle optional:

```json
{
  "name": "Acme AI",
  "language": "de",
  "accent": "#0a7d4f",
  "dashboard_theme": "acme",
  "sql_headers": {"host": "acme-sql-host", "database": "acme-sql-database",
                  "user": "acme-sql-user", "password": "acme-sql-password"}
}
```

- `language` (`de`/`en`): UI-Sprache, bis jemand selbst eine wählt. Ohne Angabe
  gilt die Sprache des Browsers.
- `accent`: die Akzentfarbe der Oberfläche als `#rrggbb` (Auswahl, Links, Kontextring,
  Hauptknöpfe, Senden-Knopf, Häkchen). Flächen und Texte bleiben neutral. Ohne Angabe
  das eingebaute Blau und neutrale Hauptknöpfe.
- `dashboard_theme`: Farben, Schrift und Logo der Dashboards aus der Sandbox
  (`sandbox/vendor/talos_dash.py`, Dateien unter `sandbox/vendor/brand/<theme>/`).
  Ohne Angabe der Profilname; gibt es kein Theme dieses Namens, gilt `talos`.
- `sql_headers`: Namen der HTTP-Header, in denen ein MCP-Client die
  SQL-Zugangsdaten schickt. Ohne Angabe `talos-sql-host` usw.

Eine Angabe in der `.env` (z. B. `TALOS_MCP_SQL_HEADER_HOST`) hat Vorrang vor dem
Profil.

Logos dürfen `.svg`, `.png`, `.webp`, `.jpg` oder `.ico` sein. Was fehlt, fällt auf
das Talos-Original zurück. Ein Ordner `data/branding/<profil>/` auf dem Host hat
Vorrang vor dem Repo (für Dateien, die nicht ins Repo sollen).

Änderungen greifen nach einem Neustart des Containers
(`docker compose up -d --build`).

Tipp für Light/Dark-Mode: SVG-Logos werden inline eingebunden. Flächen mit
`fill: currentColor` nehmen die Textfarbe des Themes an (siehe `macs/`).
