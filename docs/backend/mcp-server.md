# MCP server (outward-facing)

Talos exposes its RAG knowledge base, its skill library and its web access to
external MCP clients — Claude Desktop, Claude Code, or any other agent
that speaks the Model Context Protocol — at a single endpoint:

```
POST https://<talos-host>/mcp
```

!!! note "Two directions, two modules"
    Don't confuse this with `src/builtin_mcp.py`, which wires *external* MCP
    servers **into** Talos (Talos as MCP client). This page is the opposite
    direction: Talos **as** an MCP server.

## Transport

MCP **Streamable HTTP**, stateless flavour:

| Aspect | Behaviour |
| --- | --- |
| Requests | `POST /mcp` with a JSON-RPC 2.0 body |
| Responses | `application/json` (no SSE stream) |
| Notifications | answered with `202 Accepted`, empty body |
| `GET /mcp` | `405` — no server→client stream on a stateless server |
| `DELETE /mcp` | `204` — no sessions to tear down |
| `Mcp-Session-Id` | never issued |
| Protocol versions | `2025-06-18`, `2025-03-26`, `2024-11-05` |

Statelessness is deliberate: the tools are read-only and independent, so the
endpoint survives a restart and needs no sticky sessions behind a proxy.

## Authentication

Reuses the existing `ody_` API tokens, generated under **Settings → MCP Server**. Only
a hash is stored, so a token is shown once, when it is generated, and a lost one is
revoked and replaced. The token goes in an `Authorization: Bearer` header;
`AuthMiddleware` in `app.py` validates it before the request reaches the MCP route.

Three scopes gate the tool catalogue, and a token only ever *sees* the tools it
may call:

| Scope | Unlocks |
| --- | --- |
| `rag:read` | `rag_query`, `rag_list_collections`, `rag_list_documents`, `rag_get_document` |
| `skills:read` | `skills_list`, `skills_search`, `skills_get`, `skills_read_reference`, plus one `skill_<slug>` tool per published skill |
| `web:read` | `web_search`, `web_fetch` |
| `rag:update` | `update_rag` — never in the anonymous or browser-session defaults |

Two token profiles cover the common cases: `mcp` grants the two knowledge
scopes, `mcp_web` adds `web:read` on top. Web access is a separate scope on
purpose — a token that may read the knowledge base should not automatically
get a route out to the public internet through your SearxNG.

A logged-in browser session reaching `/mcp` from the same origin gets the full
read catalogue — it can already read all of this in the UI.

### Token-free access from the local network

**On by default.** `POST /mcp` answers without any token for callers on the
local network, so an agent framework on the same LAN needs no bearer
token in its config and no setup step. It exempts that one read-only endpoint;
everything else on the instance stays behind auth, and a caller that *does* send
a token keeps its own scopes and owner.

The default is defensible because the exemption is bounded by **client address**
rather than by trust in the caller: a request from the public internet is
refused here and falls through to normal token auth. An instance reachable only
on the LAN was already readable by everyone there via the login screen; what
changes is that a machine can read it without one.

| Variable | Default | Effect |
| --- | --- | --- |
| `MCP_OPEN` | `true` | `false` requires a token again. |
| `MCP_OPEN_NETWORKS` | loopback + RFC1918 | CIDRs that may use it. Narrow it to the calling server (`192.168.1.42/32`) when you can. |
| `MCP_OPEN_SCOPES` | all four read scopes | What an anonymous caller may reach — knowledge, skills, web and SQL by default. `sql:read` costs less than it looks: the caller still has to bring its own SQL login in the per-request headers, and `TALOS_SQL_ALLOWED_HOSTS`, once set, limits which hosts it may reach. Narrow it (e.g. `rag:read,skills:read`) to keep the web and SQL tools behind a token. |
| `MCP_OPEN_OWNER` | unset | Pins the skills view to one user. Unset means the caller sees every skill on the instance, including other users' personal ones — without a token there is no owner to scope by. |

The address check judges the **transport peer** and refuses outright when
proxy/tunnel headers are present (`core/net_trust.py`): behind Caddy or a
cloudflared tunnel every forwarded request would otherwise look local. Behind a
proxy, restrict there or issue a token.

The same anonymous defaults apply when `AUTH_ENABLED=false`.

What it costs: anyone who can reach the port from an allowed network can read
every knowledge base and every shared skill, with no audit trail per caller —
the log line says `anonymous` instead of a token id. On a flat office network
that is everyone in the building. Two ways to tighten without giving up the
convenience: narrow `MCP_OPEN_NETWORKS` to the one calling server, and set
`MCP_OPEN_OWNER` so the skills view is one user's library rather than all of
them. A token per client stays the stricter option, and is what the profiles
above exist for.

## Tools

Every tool is **read-only**, except `update_rag` (below), which starts a job against
a source the administrator configured, and `sandbox`, which runs the caller's Python
in a sandbox account of its own per MCP session (see *Sandbox aus Microsoft Agent
Framework* at the end). There is no direct ingest, no delete, no skill
authoring.
An outward-facing endpoint held open by a long-lived bearer token is the wrong
place to accept mutations, and skills in particular have a deliberate
publish/audit review step (`routes/skills_routes.py`) that a write tool would
route around.

The static catalogue is ten tools; the per-skill tools below are appended to it,
so the exact list depends on the token's owner.

### Update from Git (`rag:update`)

- **`update_rag`** — brings the knowledge bases in step with a Git repository
  (fire-and-forget, returns the job id). Optional arguments: `repo`, the id of a
  configured repository (omit for the default one), and `collection`, one knowledge
  base (omit for every base the repository feeds). A caller can only name a
  repository from the administrator's list, never a URL: otherwise a token could
  point the instance at any host and have it fetch and index what is there. The
  token profile `mcp_update` carries only this scope, for a CI job that calls it
  after a push. **Sync now** on the settings page needs no token. A caller on the
  local network can do without one too, once `mcp_update_rag_open` is switched on. It is
  off by default because this tool changes and removes documents, so it would be open
  to everyone in that network; narrow `MCP_OPEN_NETWORKS` to the calling server when
  you use it. The switch only ever applies to a caller inside that network, judged
  by its address, and a forwarded request never counts as one.

The repositories are set up under **Settings → MCP Server**: URL, branch, an optional
access token, which one is the default, and which folder goes to which knowledge base
or mini RAG. The folders are not typed: the page reads them from the repository
(`POST /api/rag/git-sync/folders`, a shallow fetch without a checkout) as soon as the
URL is entered, and offers each top-level folder with a target to pick; one left at
"do not sync" is not mapped. The worker (`src/rag_git_sync.py`) then runs a shallow fetch and hands the
files to the normal ingest:

- **What a repository owns.** A synced document has origin `git` in the document
  register and carries the repository's id. Its logical path is
  `git/<repo id>/<path in the repo>`, so equal names from two repositories stay two
  documents. A sync adds, updates and removes only documents with its own id; other
  repositories are out of its reach. Removing a repository from the list leaves its
  documents where they are.
- **A changed file replaces its old version.** Unchanged files cost a hash at most, a
  changed one becomes a new version of the same document, and a rename replaces the
  old document.
- **Uploads of the same document are taken over.** An upload in that base with the
  name or the content of a repository file is the same document, and the repository's
  version replaces it once it has been indexed, so nobody has to delete anything and
  no old version stays next to the new one. The run's message names them. A folder
  upload has to match the path as well, so `Nord/x.md` is not `x.md`. Uploads under
  other names with other content, personal documents and members of an archive stay
  untouched. A later upload of a file the repository holds is replaced by the next
  sync: the repository decides.
- **No duplicates.** Content that another repository already holds in that base is
  recorded as a duplicate, not indexed twice, and takes its place if that copy goes.
- **Removing needs the whole picture.** If the fetch fails, a configured folder is
  missing or a target base is gone, nothing is removed in that run, and the job says
  why. A renamed folder or a typo in a mapping must not empty a knowledge base. A
  document deleted by hand comes back with the next sync: the repository decides.
- **What is read.** Folders match regardless of case. Everything an indexed directory
  takes, plus `.sql`, minus archives and the `readme.*` pattern, which can be changed
  per repository. Symlinks are never followed: git checks them out as plain files.
- **The token** is stored like the other integration keys in the settings file, stays
  out of the job queue, and reaches git only through its environment, so it never
  appears on a command line, in a URL or in `.git/config`. With a token, git follows no
  redirects, so it can't be sent to another host. The login of the machine running git
  is never used, so a repository that needs a login needs a token, on a domain-joined
  Windows host as much as in the container. For Azure DevOps that is a personal access
  token with the scope *Code (Read)*.

#### Leaving folders out

A file belongs to the most specific folder that is mapped. A top-level folder without a
mapping is not synced. A folder inside a synced one goes where that one goes, unless it
has a mapping of its own: to another target, and then it lands only there, or to
**Do not sync** (`@none`), which keeps it out. A skill folder inside a synced folder is
therefore never indexed as documents. The settings page lists the subfolders below each
mapped folder with a target to pick.

What a deselected folder brought in earlier leaves the base on the next sync, also when
no folder is left: the run then only removes.

#### Skills from the repository

A folder mapped to **Skill library** holds skills instead of documents: every folder
below it with a `SKILL.md` is one, its other files are the skill's bundle. They land in
the shared skill library (`src/git_skills_sync.py`), new ones switched on.

- **One skill per name.** A library skill with the name of a repository skill is taken
  over: the repository's version replaces it and it keeps its on/off switch. That is
  how the sample skills shipped with Talos move to the repository without ending up
  twice, and the sample seeder leaves such a name alone from then on. A name of a
  built-in system skill is skipped, since that one ships with the code. A name another
  repository brought in is refused and reported.
- **The repository decides.** A synced skill edited in the app is put back on the next
  run, and one that left the repository leaves the library, though only after a run
  that saw every configured folder. Skills that never came from a repository are not
  touched.
- **Checked on a timer.** Nobody calls `update_rag` for a changed skill, so each
  repository is checked every `skills_interval_minutes` (default 60, 0 = never, at
  least 5). A check is a shallow fetch; the library is only written when the commit
  moved or a synced skill was changed in the app. Every sync of the repository,
  `update_rag` included, syncs the skills as well.
- **Runs in the app**, not in the ingest worker, because the library lives in the app
  database. It uses a checkout of its own.

The last run of each repository is kept in `data/rag/git_sync/<repo id>.json` and shown
on the settings page, because finished jobs expire from the queue.

### RAG (`rag:read`)

- **`rag_query`** — hybrid dense+sparse Qdrant retrieval followed by the
  cross-encoder rerank. Arguments: `query` (required), `collections` (a list of
  knowledge-base ids — several are searched together and their hits merged by
  rerank score; omit for the default base), `topK` (1–20, default from the saved
  `search_top_k`), `language`, `owner`, `scope`. By default the `sql` knowledge
  namespace is excluded, exactly as the chat pipeline does; passing an explicit
  `scope` overrides that.

    Each hit carries the matched chunk's **whole section** (the `expanded`
    field the retrieval pipeline already produces for small-to-big injection),
    not an 800-character snippet, so one call is normally enough to answer
    from — a client driving its own agent loop cannot be relied upon to make a
    second `rag_get_document` call. The passage budget is shared across the
    hits, so 20 results still fit inside `MAX_TEXT_CHARS`.

    `language` is accepted because agent frameworks send it; it does not change
    retrieval, which is multilingual on both the embedder and the reranker.
    `rag_search`, the pre-rename name, is still accepted but no longer listed.

- **`rag_list_collections`** — the knowledge bases this instance serves (id,
  name, description, language, document count), from `src/rag_registry.py`.
  Registry-driven, so it still answers when Qdrant is down.
- **`rag_list_documents`** — one row per indexed source file with its chunk
  count. `filter` matches filename or path, case-insensitively; `collection`
  picks the base.
- **`rag_get_document`** — the indexed text of one document in reading order.
  Pass the `collection` from the `rag_query` hit when the document lives outside
  the default base. Reads from Qdrant only, never from the filesystem, so an
  unindexed `source` simply doesn't resolve.

### Skills (`skills:read`)

Two libraries go out, the same two the agent's own skill menu offers
(`src/skill_menu.py`): the **shared library** — the SKILL.md packages switched
on in **Settings → Skills**, uploads, bundled samples and Git-synced skills
alike — and the **learned skills** of the caller (published only). The shared
library is the same for every caller, is listed under the category `library`,
and wins a name collision.

- **`skills_list`** — both libraries, shared first.
- **`skills_search`** — relevance-ranked skills for a task description.
  `published_only` is forced on: a draft is unreviewed, and this result reaches
  a model that will follow it as a proven procedure.
- **`skills_get`** — the full `SKILL.md`.
- **`skills_read_reference`** — a supporting file under the skill's directory.
  Traversal outside it is refused by `SkillsManager`.
- **`skill_<slug>`** — one tool per published skill, taking no arguments and
  returning that skill's `SKILL.md`. Same content as `skills_get`, reachable
  without the model first having to search: a client whose agent framework
  filters tools *by name* can grant a role its skills through the
  tool list itself. A skill is a written procedure, not something Talos
  executes — the tool description says so, so a model doesn't sit waiting for
  side effects. Capped at `MAX_SKILL_TOOLS` (60) so a large library can't bury
  a client's palette; past the cap `skills_search` remains the way in. Names are
  lowercased and non-`[a-z0-9_-]` characters become underscores; a name that
  collides with an earlier one is skipped rather than shadowing it.

Both shapes obey the same two gates: the learned skills are owner-scoped on disk, so a
token only sees learned skills owned by the user who created it, and the administrator's
allowlist (**Settings → MCP**) narrows the tool list as well as the search. An
empty result says so explicitly rather than leaving the caller to guess, and a
`skill_*` name this caller was never offered comes back as an unknown tool —
never as "not allowed", which would confirm the skill exists.

### Web (`web:read`)

- **`web_search`** — the public internet through your self-hosted SearxNG.
  Arguments: `query` (required), `max_results` (1–20, default 6), `language`,
  `category`, `time_range`, `page`.
- **`web_fetch`** — one page's readable text, chrome stripped. HTML, text,
  JSON and XML only; `max_chars` is 500–20000, default 8000.

Both wrap `src/web_search.py`, so everything that guards the agent's own web
access guards this endpoint too:

- the administrator's **domain allow/deny policy** — filtered results are
  reported as filtered, not silently dropped;
- the **SSRF guard** on `web_fetch`, re-checked on every redirect hop, so a
  public URL cannot bounce a caller onto Qdrant, vLLM or the LAN;
- the **outbound leak guard**, which rejects queries long enough to be pasted
  document content.

The leak guard's session-scoped half is inert here: it compares a query against
the documents retrieved in a Talos *chat session*, and an MCP caller has no
session, so there is no such context to leak.

!!! warning "This is outbound internet from your server"
    `web:read` lets a token holder drive requests out of your infrastructure.
    Grant it deliberately — that's why it isn't in the plain `mcp` profile.

## Settings (Settings → MCP Server)

Scopes decide what one *token* may reach; this page decides what the *instance*
hands out at all. It is deliberately separate from Settings → Web Access: a
long-lived bearer token on someone else's machine is not the same trust level
as a logged-in browser session, so the two get their own policy.

| Setting | Effect |
| --- | --- |
| `mcp_web_enabled` | Off removes `web_search` / `web_fetch` from the catalogue, whatever the token's scopes say. The in-app agent is unaffected. |
| `mcp_sandbox_enabled` | Off removes `sandbox` from the catalogue and refuses calls to it. On by default. |
| `mcp_web_inherit` | On (default) = the Web Access policy applies verbatim. Off = the `mcp_web_*` values below apply and the web-UI policy is ignored for `/mcp`. |
| `mcp_web_searxng_url` | A different SearxNG for MCP callers. Empty = the same one the UI uses. |
| `mcp_web_domain_allowlist` / `_blocklist` | The MCP-only domain policy. Same semantics as the web-UI lists: blocklist always wins, a non-empty allowlist is allowlist-only. |
| `mcp_web_max_results` / `mcp_web_max_fetch_chars` | Defaults for callers that don't name a size. A caller's own request still wins, bounded by the hard caps in `src/web_search.py`. |
| `mcp_web_tools` | Which web tools are offered. Dropping `web_fetch` leaves a caller able to see what exists without using this instance to read it. |
| `mcp_web_safesearch` | SearxNG's own filter level (0/1/2) for MCP searches. MCP-only: it is passed beside `policy`, so an instance can inherit the web-UI domain lists and still filter differently here. The in-app agent always searches at 0. |
| `mcp_rag_enabled` | Off removes the whole `rag_*` family, whatever the token's scopes say. The in-app agent keeps its full retrieval. |
| `mcp_rag_inherit` | On (default) = every knowledge base in the registry is reachable. Off = only `mcp_rag_allowed` is. |
| `mcp_rag_allowed` | Base ids shared in selected mode. A withheld base is missing from `rag_list_collections` and refused by name, with the allowed ids in the error. A caller that names no base searches the allowed ones rather than falling through to `default`. |
| `mcp_rag_tools` | Which `rag_*` tools are offered. Default is all four; dropping `rag_get_document` leaves a caller able to search and cite passages but not to pull whole documents out of the instance. |
| `mcp_rag_max_results` | Ceiling on the passages one `rag_query` returns (1–20). A smaller request, or a smaller pipeline default, still wins. |
| `mcp_rag_allowed_scopes` | Namespaces (`src/rag_scopes.py`) an MCP caller may name in `rag_query`'s `scope`. **Empty by default, and empty means none** — the SQL schema files (the databases' mini RAGs, see [RAG service](rag-service.md)) are not reachable from outside unless `sql` is named here. Asking for a withheld scope is refused, not silently downgraded to an ordinary search. |
| `mcp_skills_enabled` | Off removes the whole `skills_*` family. |
| `mcp_skills_inherit` | On (default) = exactly the library enabled in Settings → Skills goes out. Off = only `mcp_skills_allowed` does. |
| `mcp_skills_allowed` | Skill names shared in selected mode. Gated names are refused with "not shared over MCP" so a client stops re-spelling them. |
| `mcp_skills_tools` | Which `skills_*` tools are offered. |
| `mcp_skills_per_skill_tools` | On (default) = each published skill is also its own `skill_<slug>` tool. Off keeps the `skills_*` tools but stops a large library filling a client's palette — and stops the catalogue listing every procedure by name. |
| `mcp_update_rag_open` | On = a caller on the token-free network may start `update_rag` without a token. Off (default) = it takes one everywhere. |
| `rag_git_repos` | The Git repositories `update_rag` syncs from, see [above](#update-from-git-ragupdate). Validated on save: http(s) only, no credentials in the URL. |
| `mcp_sql_dns_search` | Domains the SQL sandbox completes a short host name with (`sqlserver` → `sqlserver.corp.example`), comma- or space-separated. Sent with every `sql_query` call, so it applies on save without a restart. See [Deployment](#deployment). |
| `mcp_rate_limit_per_minute` | `tools/call` ceiling per API token; 0 (default) = no limit. In-process and per worker — it exists to stop one token walking the index in a loop, not as a distributed quota. Over the limit the caller gets a tool result saying so, not a transport error, so the model waits instead of treating the session as broken. |

There is **one** skill library. Selected mode narrows which of the existing
published skills leave the instance — it never introduces a second copy, and it
can't widen access to drafts or another user's skills, because `index_for` /
`published_only` still run first.

The same holds for knowledge bases: there is **one** registry (Settings → RAG),
and this page only narrows which of it leaves the instance. The retrieval
pipeline itself is still configured there and read by the MCP tools directly —
this page never re-tunes it.

The policy is applied in `mcp_public.call_tool`, on a copy of the call's
arguments, and never inside the tool bodies: `src/rag_api.py` (the outward REST
service) and the in-app agent share those bodies and must keep reaching every
base.

Every family follows the same two-step shape — a family switch, then a tool
allow-list — and every allow-list means *all of them* when the key is absent
(so an upgrade never removes a working tool) but *none of them* when it is
explicitly empty (so unticking everything in the UI does what it looks like).
The handshake's `instructions` string is assembled from the tools that survive
those gates, so a client is never told to reach for a tool it cannot see.

## Client setup

Claude Code:

```bash
claude mcp add --transport http talos https://<talos-host>/mcp --header "Authorization: Bearer ody_..."
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "talos": {
      "type": "http",
      "url": "https://<talos-host>/mcp",
      "headers": { "Authorization": "Bearer ody_..." }
    }
  }
}
```

Smoke-test by hand:

```bash
curl -sS https://<talos-host>/mcp -H "Authorization: Bearer ody_..." -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Behaviour worth knowing

- **Tool failures are not JSON-RPC errors.** A tool that can't do its job
  returns a successful result carrying `isError: true` and a readable message,
  which is what lets the calling model correct itself. JSON-RPC errors are
  reserved for malformed protocol frames.
- **An unreachable backend is a tool error, not a 500.** For RAG the message
  carries the real reason from `rag_singleton.last_init_error()`; for the web
  tools it carries SearxNG's own diagnosis.
- **Outputs are capped** at ~24k characters per call, with an explicit
  truncation note.
- **Calls time out after 120s** so an unreachable Qdrant or rerank endpoint
  can't hold a client's request open. `sandbox` gets 600s plus time to hand
  back its files.
- **Tracebacks never reach the client** — they're logged server-side and the
  client gets the exception type and message only.

## Where the code lives

| File | Role |
| --- | --- |
| `src/mcp_public.py` | tool catalogue, scope gating, dispatch — transport-free and unit-tested |
| `src/mcp_settings.py` | the administrator's policy: which tools are offered, and whether web / RAG / skills inherit the web-UI settings |
| `src/rag_git_sync.py` | what `update_rag` starts: fetching a repository and mirroring its folders into the knowledge bases |
| `src/mcp_sandbox.py` | the `sandbox` tool: session accounts, files in and out, cleanup |
| `routes/mcp_public_routes.py` | JSON-RPC / HTTP shell, `Mcp-Session-Id` for the sandbox |
| `routes/api_token_routes.py` | mints the `rag:read` / `skills:read` / `web:read` scopes |
| `src/web_search.py` | SearxNG client, domain policy, SSRF guard — wrapped, not reimplemented |
| `tests/test_mcp_public.py` | scope gating, tool contracts, JSON-RPC framing |
| `tests/test_mcp_settings.py` | policy separation: MCP domain lists vs the web UI's, knowledge-base and skill gating |

The split keeps the tools callable without a server, so a stdio wrapper could
reuse `src/mcp_public.py` verbatim if a local-only client ever needs one.
# SQL Server aus Microsoft Agent Framework

Das zusätzliche Tool `sql_query` führt eine einzelne SELECT-Abfrage in einer
separaten SQL-Sandbox aus. Es benötigt einen Talos-API-Token mit Scope `sql:read`
(Token-Profil `mcp_sql`). Bestehende MCP-Profile erhalten diesen Scope nicht automatisch.

Unter **Einstellungen → MCP → SQL Server über MCP** lässt sich `sql_query`
ein- und ausschalten. Nach dem Speichern blendet ein ausgeschaltetes Tool sich
aus dem MCP-Katalog aus; auch direkte Aufrufe werden abgewiesen. Der Schalter
ist standardmäßig an. Die SQL-Sandbox muss zusätzlich eingerichtet sein.

## Deployment

In `.env` setzen:

```dotenv
TALOS_SQL_SANDBOX_KEY=<eigener-zufaelliger-langer-secret>
TALOS_SQL_PORT=1433
# Optional. Leer = jeder vom Client genannte Host wird akzeptiert.
TALOS_SQL_ALLOWED_HOSTS=sqlserver.example.internal,*.corp.example
# Optional. Suchdomänen, mit denen ein Kurzname vervollständigt wird.
TALOS_SQL_DNS_SEARCH=example.internal
```

Aus dem aktualisierten Checkout bauen und starten:

```sh
docker compose -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.sql.yml up -d --build
```

Die SQL-Sandbox verwendet das Sandbox-Image mit einem eigenen SQL-only-Server,
ohne Shell-/Datei-API, ohne persistente Volumes und unter einem unprivilegierten
Benutzer. Sie erreicht das Datenbanknetz über das normale Docker-Netz; DNS,
Routing und die DB-Firewall müssen diesen Zugriff erlauben. Die normale
Code-Sandbox bleibt ausschließlich im internen Netz. Der SQL-Port wird nicht
am Docker-Host veröffentlicht. `TALOS_SQL_ALLOWED_HOSTS` nimmt kommagetrennt
exakte Hostnamen, `*.domain`-Suffixe und `*` für jeden Host; leer bedeutet
„keine Liste konfiguriert" und lässt jeden Host durch — gedacht für Clients,
die den Host erst zur Laufzeit kennen. Die übrigen Schranken bleiben: der
Aufrufer muss die Zugangsdaten der Datenbank selbst mitbringen, der Hostname
muss blank sein (kein Port, kein Connection-String-Fragment), und der Port
steht über `TALOS_SQL_PORT` fest. Wer aus einem nicht vertrauenswürdigen Netz
erreichbar ist, setzt die Liste. DB-Verbindungen verlangen Verschlüsselung.

Ein Kurzname wie `sqlserver` wird im Container nur aufgelöst, wenn der
Docker-Host eine DNS-Suchdomäne hat — Docker reicht dessen Suchliste durch, und
ein Server mit fester Adresse hat oft keine. Der Treiber meldet dann Fehler
20009 („Adaptive Server is unavailable or does not exist"), obwohl derselbe
Name auf jedem Arbeitsplatz der Domäne funktioniert. Dafür gibt es die
DNS-Suchdomäne, einzutragen in der Oberfläche unter Einstellungen → MCP →
„SQL Server über MCP" (`mcp_sql_dns_search`, wirkt nach dem Speichern) oder als
`TALOS_SQL_DNS_SEARCH` am Sandbox-Container; beide nehmen eine oder mehrere
Domänen, komma- oder leerzeichengetrennt, und die aus der Oberfläche kommen
zuerst. Die Sandbox hängt sie der Reihe nach an einen Namen ohne Punkt und nimmt
den ersten, der sich auflösen lässt. Volle Namen und IP-Adressen bleiben, wie sie sind, und
ein Kurzname, den keine der Domänen kennt, wird unverändert versucht. Die
Host-Liste gilt für beide Schreibweisen: `sqlserver` passiert sie, wenn der
Kurzname oder der vervollständigte Name darin steht.

Der übergebene SQL-Login muss auf dem SQL Server ausschließlich die benötigten
Leserechte besitzen. Die Syntaxprüfung blockiert mehrere Statements,
Schreiboperationen, SELECT INTO und externe/arbiträre Funktionsaufrufe; sie
ersetzt keine Datenbankberechtigungen. Es wird nie committed, und jede
Verbindung wird nach dem Aufruf zurückgerollt und geschlossen. Manche
SQL-Server-spezifischen Funktionen werden von der konservativen Prüfung abgelehnt.

## Vorläufiger Request-Vertrag

Die Zugangsdaten gehören **auf jeden tools/call-HTTP-Request**, nicht in die
Tool-Argumente oder den Prompt:

Die Headernamen sind die Standardnamen. Ein Branding-Profil kann sie umbenennen
(`brand.json` → `sql_headers`, siehe `branding/README.md`), die Variablen in
der letzten Spalte haben Vorrang vor beidem. Die Beschreibung des Tools
`sql_query` nennt immer die Namen, die die Instanz tatsächlich erwartet.

| Header | Inhalt | Optionaler abweichender Headername via Env |
|---|---|---|
| `Authorization` | `Bearer ody_…` | bestehende Talos-Authentifizierung |
| `talos-sql-host` | DNS-Name oder IPv4-Adresse, ohne Port | `TALOS_MCP_SQL_HEADER_HOST` |
| `talos-sql-database` | Datenbankname | `TALOS_MCP_SQL_HEADER_DATABASE` |
| `talos-sql-user` | SQL-Login | `TALOS_MCP_SQL_HEADER_USER` |
| `talos-sql-password` | Passwort | `TALOS_MCP_SQL_HEADER_PASSWORD` |

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "sql_query",
    "arguments": {"query": "SELECT TOP (10) name FROM sys.tables", "max_rows": 100}
  }
}
```

Das MCP-Textresultat enthält JSON mit `columns`, `rows` (Arrays in derselben
Spaltenreihenfolge), `row_count` und `truncated`. Default: 100 Zeilen,
Maximum: 1000 Zeilen und ungefähr 20.000 Zeichen. Bei `truncated: true` die
Abfrage eingrenzen. Dezimalwerte bleiben als Strings exakt. Fehler liefern
`isError: true`, ohne Treiberfehler oder Zugangsdaten auszugeben.
Login-Timeout: 10 Sekunden, SQL-Timeout: 30 Sekunden, Prozesslimit: 45 Sekunden.
Maximal vier Abfragen laufen gleichzeitig; weitere Aufrufe melden `busy`.

## Fehlersuche

Der Aufrufer bekommt bewusst nur feste Fehlercodes — sie verraten weder
Treibermeldungen noch Zugangsdaten. Zum Debuggen sind sie zu grob: `query_failed`
deckt ein falsches Passwort, einen nicht erreichbaren Host und einen Tippfehler
im Spaltennamen gleichermaßen ab. Der Grund steht deshalb serverseitig in zwei
Logs.

**Talos** — welcher Fehlercode für welche Verbindung, plus die Query:

```sh
docker compose logs -f talos | grep sql_query
```

Hier erscheinen auch die Fälle, die den Container nie erreichen: ein fehlender
`talos-sql-*`-Header, ein Host mit Port oder Connection-String-Fragment, und eine
nicht deployte Sandbox (mit dem Namen der fehlenden Variable).

**Die Sandbox** — die Treibermeldung selbst:

```sh
docker compose logs -f talos-sql-sandbox
```

Der Worker schreibt seine Diagnose nach stderr, die Sandbox liest sie und
protokolliert sie. Ebenfalls dort: ein nicht passender Sandbox-Key, ein durch
`TALOS_SQL_ALLOWED_HOSTS` abgewiesener Host (mit der geltenden Liste), ein
durch `TALOS_SQL_DNS_SEARCH` vervollständigter Kurzname, ein belegtes
Slot-Kontingent und ein Timeout.

Das Passwort steht in keinem der beiden Logs, und der Request-Body wird nie
protokolliert.

## Beispiel: Microsoft Agent Framework (Python)

Microsofts [MCPStreamableHTTPTool-Dokumentation](https://learn.microsoft.com/en-us/python/api/agent-framework-core/agent_framework.mcpstreamablehttptool?view=agent-framework-python-latest)
beschreibt den `headers`-Parameter. Mit Geheimnissen aus der Umgebung:

```python
import os
from agent_framework import MCPStreamableHTTPTool

sql_tool = MCPStreamableHTTPTool(
    name="talos_sql",
    url=os.environ["TALOS_MCP_URL"],  # https://talos.example/mcp
    headers={
        "Authorization": "Bearer " + os.environ["TALOS_API_TOKEN"],
        "talos-sql-host": os.environ["DB_HOST"],
        "talos-sql-database": os.environ["DB_NAME"],
        "talos-sql-user": os.environ["SQL_USER"],
        "talos-sql-password": os.environ["SQL_PASSWORD"],
    },
)
```

Das Tool innerhalb des Async-Kontexts des Agent Frameworks verwenden. Für unterschiedliche
DB-Zugangsdaten getrennte Client-Kontexte verwenden. Talos speichert diese
Header nicht und übernimmt keine Zugangsdaten von vorherigen Requests.
Agent → Talos über HTTPS betreiben und diese Header im vorgeschalteten Proxy
nicht protokollieren. Ein echter Agent-/DB-Integrationstest benötigt den finalen
Client-Vertrag und eine erreichbare SQL-Server-Testdatenbank.

# Sandbox aus Microsoft Agent Framework

Das Tool `sandbox` führt Python-Code in der Code-Sandbox aus, mit denselben
Bibliotheken wie im Talos-Chat (pandas, matplotlib, openpyxl, python-docx, die
Dashboard-Vorlagen unter `/opt/talos/vendor`). Talos ist dabei nur die
Verarbeitung: Dateien kommen im Aufruf herein, erzeugte Dateien gehen im
Ergebnis zurück, und nach dem Ende der Session ist auf Talos nichts mehr davon da.

Scope `sandbox:exec`. Er gehört zu den Rechten ohne Token (`MCP_OPEN_SCOPES`
leer), ein Client im LAN braucht also keinen Token. Für Tokens gibt es das
Profil `mcp_sandbox`. Unter **Einstellungen → MCP → Sandbox über MCP** lässt
sich das Tool ausschalten; standardmäßig ist es an. Ist die Code-Sandbox
abgeschaltet (`TALOS_SANDBOX_TOOLS=false`), fehlt das Tool ebenfalls.

## Aufruf

```json
{"jsonrpc": "2.0", "id": 2, "method": "tools/call",
 "params": {"name": "sandbox",
            "arguments": {
              "code": "import pandas as pd
df = pd.read_excel('umsatz.xlsx')
df.groupby('kunde').sum().to_excel('output/summe.xlsx')",
              "files": [{"name": "umsatz.xlsx", "content": "<base64>", "encoding": "base64"}],
              "timeout": 120}}}
```

- `code` (Pflicht): Python. Shell-Befehle laufen über `subprocess`.
- `files`: Dateien fürs Arbeitsverzeichnis, `encoding` `text` (Standard) oder
  `base64`. Nur Dateinamen, keine Ordner. Höchstens 50 pro Aufruf; der ganze
  Request darf 25 MB groß sein, also rund 18 MB Dateien.
- `timeout`: 1–600 Sekunden, Standard 120.

Das Ergebnis enthält zuerst einen Textblock mit Exit-Code, Ausgabe und der
Liste der erzeugten oder geänderten Dateien, danach je Datei einen Block:
Bilder als `image`, Textdateien (CSV, JSON, HTML, Markdown, SVG …) als
`resource` mit `text`, alles andere als `resource` mit base64-`blob`. Jeder
Dateiblock trägt den Pfad im Arbeitsverzeichnis in `_meta.path`. Zurück gehen
höchstens 20 Dateien, 10 MB je Datei und 15 MB insgesamt; was darüber liegt,
steht nur mit Name und Größe im Textblock. Ein Exit-Code ungleich 0 oder ein
Timeout ergibt `isError: true`.

## Sessions

Bei `initialize` gibt Talos einen `Mcp-Session-Id`-Header zurück, sofern der
Aufrufer `sandbox` nutzen darf; die MCP-Client-Bibliotheken schicken ihn danach
von selbst mit. Alle `sandbox`-Aufrufe einer Session laufen unter einem eigenen
Linux-Konto mit eigenem Arbeitsverzeichnis, Dateien bleiben also zwischen den
Aufrufen liegen. Python-Variablen nicht: jeder Aufruf ist ein neuer Prozess.

Das Konto wird samt Dateien gelöscht, wenn der Client die Session beendet
(`DELETE /mcp` mit dem Header) oder nach 30 Minuten ohne Aufruf. Beim Start
der App werden alle MCP-Konten entfernt, die noch in der Sandbox liegen, weil
die Sessions nur im Speicher der App stehen. Eine unbekannte Session-Id (nach
einem Neustart oder nach Ablauf) bekommt einfach ein neues, leeres Konto; der
Textblock sagt dann, dass frühere Dateien nicht mehr da sind. Ohne Session-Id
bekommt jeder Aufruf ein Konto nur für sich.

Das Konto heißt nach einem Hash der Session-Id (`talos_mcp_…`), nie nach der Id
selbst: Die Id ist der Schlüssel zum Arbeitsverzeichnis und steht deshalb in
keinem Pfad und keinem Log.

## Abschottung

- Die Sandbox hat kein Netz (`sandbox-net` ist intern).
- Die App lehnt jede Anfrage von der Sandbox-Adresse ab
  (`core/net_trust.is_sandbox_peer`), Code kommt also nicht an `/mcp` oder
  `web_fetch` heran.
- Der Sandbox-Daemon lehnt Aufrufe aus dem eigenen Container ab, und Nutzer-Code
  erbt keine Variablen, deren Name auf `KEY`, `SECRET`, `TOKEN` oder
  `PASSWORD` endet.
- Das Upload-Volume der App ist nicht in die Sandbox eingebunden.

## Auf Seite des Agenten

Dateien sollten nicht durch das Modell laufen. Am einfachsten gibt das Agent Framework dem
Modell eine eigene Funktion (etwa `run_code(code, files=[Namen])`), die die
Dateien aus dem eigenen Speicher als base64 anhängt, `sandbox` aufruft, die
zurückgegebenen Dateien speichert und dem Modell nur stdout und Dateinamen
weitergibt. So bleibt base64 auch aus dem Chatverlauf draußen.
