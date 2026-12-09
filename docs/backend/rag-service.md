# RAG service (outward-facing REST)

Talos's knowledge bases are also reachable as a plain REST service on their own
port — no MCP, no Talos session, no agent framework required:

```
http://<talos-host>:7010
```

Use it when the calling software already has its own agent framework (Microsoft Agent Framework,
LangChain, a hand-rolled loop) and wants the knowledge bases as ordinary HTTP
tools. `GET /openapi.json` describes the whole surface, so the endpoints can be
imported as tool definitions instead of written by hand; `/docs` is the
browsable version.

!!! note "Three ways in, one index"
    `POST /mcp` (see [MCP server](mcp-server.md)) exposes the same retrieval as
    MCP tools, `/api/rag/*` backs the admin UI, and this service is the machine
    API. All three read the same Qdrant collections — nothing is duplicated.

## Several knowledge bases

A knowledge base ("RAG DB") is a named index with its **own Qdrant collection**.
Isolation is physical rather than a metadata filter, so a filter bug cannot leak
documents across bases, the content count is exact, and rebuilding or deleting
one base leaves the others untouched.

| Field | Meaning |
| --- | --- |
| `id` | URL segment, immutable. Derived from the name when not given. |
| `name` | Display name. |
| `description` | What is in it — written for the caller (and for a model choosing which base to query). |
| `language` | Primary language of the content, e.g. `de`. Descriptive metadata; it does not change the pipeline. |
| `content_count` | Indexed documents (source files), read live from Qdrant. |
| `chunk_count` | Embedded passages behind those documents. |
| `url` | Where to query this base. |

The catalogue lives in `data/rag/registry.json` — a file, not the app DB,
because the ingest worker runs in its own container and shares only the `data/`
volume.

The `default` base is seeded automatically and pinned to the historical
`talos_rag` collection, so everything indexed before this existed stays where it
was and Talos chat is unaffected. It cannot be deleted.

## Mini RAGs

Every SQL database in Settings → Integrations has its own *mini RAG*: a small
knowledge base for that database's schema, catalogue and join files. It is retrieved
only while the SQL source is active, so the model can find its way around the
database.

Apart from that it **is** a knowledge base: a registry entry with `kind: "mini"`, its
own Qdrant collection and its own pipeline settings. It takes the same parsing,
chunking and enrichment, has the same settings form and the same document tools
(upload, folders, versions, replace, re-index, explorer, test search), and the
/rag workspace opens it at `#/rag/<id>` like any base. There is no second code path.

**Always bound to a database.** `src/rag_mini.py` creates the entries from the
configured databases when the catalogue is listed or the connections are saved, and
there is no other way to create one. The name follows the database, the binding uses
its stable id. Removing a database does not delete uploaded files as a side effect:
its mini RAG becomes orphaned (`connection: null`), which means it is not retrieved,
refuses new documents, and is the only state in which it can be deleted.

Its settings tab can move a mini RAG to another configured database
(`PATCH /api/rag/bases/<id>` with `connection_id`), but never to none. If the target
already has one, the two trade databases and each keeps its documents and settings.
When that would orphan an empty mini RAG, the empty one is deleted.

**Retrieval.** `rag_mini.retrieve_sections` searches the mini RAG of every enabled
database that has documents, using each one's top-k, candidates, thresholds, context
budget and section expansion. With several databases the budget is shared and each
passage names its database, which is what the model passes to `query_sql`. A new mini
RAG starts with these values, as ordinary overrides visible in its settings:

| Setting | Start | Why |
| --- | --- | --- |
| Chat top-k | 12 | Schema files chunk into many small pieces, and a question touches several. |
| Context budget | 16000 characters | Room for those hits. |
| Expand to section | on, at most 4000 characters | A chunk often lacks the heading or sentence that explains it, but one hit must not take most of the budget. |
| Rerank floor | 0 | A German question about English table names scores low without being irrelevant. |
| Auto keywords | 5 per chunk | Connects business terms to technical names. One LLM call per chunk at ingest; without an ingest LLM it does nothing. |
| PII redaction | off | It would rewrite identifiers and sample values into placeholders. |

They are stored as given, so they don't follow a later change of the global value.
Chat's lexical gate doesn't apply, because a question and the table it needs may share no word. "Insert
knowledge automatically" and the query rewrite are chat options and have no effect
here.

**During a turn.** With the database switch on, the agent loop searches once before
the first model call, using only the user's own words: the current question and the
one before it, so that a follow-up makes sense. After that the model decides. `query_sql`
with `action: "knowledge"` and `query` in plain words runs the same search whenever a
result shows a table, column or value it can't place. Nothing searches on its own
during the turn, and the answer lands at the end of the prompt like any tool result.

**Nothing else reads it.** `list_bases()` leaves mini RAGs out unless asked, so chat,
`rag_navigate`, the MCP tools and this REST service don't see them, and this service
answers 404 for their ids. Inside a chat only the database switch opens them, through
`query_sql`. The one way in from outside is `rag_query`'s `scope: "sql"`,
which only works after an administrator named it in `mcp_rag_allowed_scopes`.

### Older schema files

Schema files used to live in the default base, tagged `meta.scope == "sql"`. Such
documents stay there, excluded from every ordinary read (`src/rag_scopes.py`) and
still retrieved, until an administrator moves them, since only they know which
database the files describe. The default base reports them as `legacy_sql_count`,
the /rag overview offers the move, and `POST /api/rag/bases/<id>/adopt-legacy-sql`
runs it as a worker job: the file is copied, indexed anew with the mini RAG's
settings, and the original is removed only once that succeeded.

## Per-base pipeline settings

Each base can run its own pipeline. Talos's `rag_pipeline` settings block is the
set of **defaults**; a base stores only the keys it deliberately changes
(`src/rag_config.py`), and inherits the rest. Change the global reranker and
every base that never overrode it follows along.

| | |
| --- | --- |
| **Global only** | `enabled`, `provider`, `qdrant_url`, `qdrant_api_key` and the external-retrieval fields. There is one vector store per deployment; a per-base value would let a settings mistake split the index across two of them. |
| **Per base** | Embedding model, reranker, sparse model, every top-k/threshold, the query prefix and context prompt, and all ingest lanes (ASR, VLM, contextual retrieval, keywords, PII redaction, code, images). |

A base of scanned PDFs can therefore run the per-page VLM lane that a base of
Markdown notes would only be slowed down by.

Overrides live in the same `data/rag/registry.json` as the catalogue, for the
same reason: the ingest worker shares the data volume, not the app database. A
value that merely equals the global default is stored as *inherited* rather than
as an override, so it keeps following later changes to that default.

Two places consume the resolved config, and both are per base:

* **Retrieval** — `VectorRAG` holds its base's config on the instance and reads
  the query path from it. Several bases live in one app process, so bridging
  the config onto process env (as Talos used to) would have them overwrite each
  other's endpoints.
* **Ingest** — the job carries a snapshot of its base's config, captured when it
  was *enqueued*, and applies it to the worker process env. A job therefore
  ingests with the pipeline it was queued under, not with whatever an admin
  saved while it waited in the queue.

The management UI for this is the `/rag` workspace: an overview of the bases,
each base with its own **Content** and **Settings** tabs, and a separate page
for the global defaults. `GET`/`PUT /api/rag/bases/{id}/config` is the endpoint
behind it, returning the effective config, the inherited defaults and the list
of overridden keys in one response.

## Permissions

There are none per base, deliberately. `GET /v1/rags` is the catalogue the
calling software reads to build **its** permission model — it decides which of
its users may reach which URL. Talos gains no user/ACL system for this.

What does exist is an optional gate on the service as a whole: set `RAG_API_KEY`
and every request must carry it as `X-API-Key` or `Authorization: Bearer`. Unset
— the default — means open, which is only safe while the port is bound to
loopback or a trusted network. `/health` is always reachable.

## Endpoints

### Catalogue

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/rags` | Every base with name, description, language, counts, URL. `?counts=false` skips the Qdrant round-trip. |
| `POST` | `/v1/rags` | Register a base: `{name, description, language, id?}`. |
| `GET` | `/v1/rags/{id}` | One base. |
| `PATCH` | `/v1/rags/{id}` | Edit name/description/language. |
| `DELETE` | `/v1/rags/{id}` | Unregister; `?drop_data=false` keeps the vectors. |

### Retrieval — the same three tool-calls

| Method | Path | Equivalent tool |
| --- | --- | --- |
| `POST` / `GET` | `/v1/rags/{id}/search` | `rag_query` |
| `GET` | `/v1/rags/{id}/documents` | `rag_list_documents` |
| `GET` | `/v1/rags/{id}/document?source=…` | `rag_get_document` |

Every retrieval response carries **both** views:

* `text` — the rendered block, byte-identical to what an MCP client receives.
  Hand it straight to a model and the behaviour matches Talos's own.
* `results` / `documents` — the same hits as structured rows, for callers that
  render their own.

One retrieval produces both; the reranker is a remote call, so the endpoint
never searches twice.

### Ingest

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/rags/{id}/documents` | Multipart upload; queues an ingest job. |
| `POST` | `/v1/rags/{id}/directory` | Index a directory that exists **on the Talos host**. Disabled unless `RAG_API_INGEST_DIRS` lists allowed roots. |
| `DELETE` | `/v1/rags/{id}/document?source=…` | Remove one document's chunks. |
| `GET` | `/v1/jobs/{job_id}` | Ingest progress. |

Indexing is asynchronous — the rag-ingest-worker container does the parse,
chunk, embed and upsert — so a base's `content_count` only rises once its job
completes.

A base's Qdrant collection is created on **first use**, sized by the embedding
model live at that moment — registering a base while the embedder is down is
still valid, the base just reports `available: false` until it is back.

## Example

```bash
# What is available?
curl -s http://talos:7010/v1/rags | jq '.rags[] | {id, name, content_count}'

# Create one and fill it
curl -s -X POST http://talos:7010/v1/rags \
  -H 'Content-Type: application/json' \
  -d '{"name":"Service Manuals","description":"Machine documentation","language":"de"}'

curl -s -X POST http://talos:7010/v1/rags/service-manuals/documents \
  -F 'files=@manual.pdf'

# Query it
curl -s -X POST http://talos:7010/v1/rags/service-manuals/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"Getriebe wechseln","k":5}' | jq -r .text
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `RAG_API_ENABLED` | `true` | Set false to not start the service. |
| `RAG_API_PORT` | `7010` | Listen port (inside the container it is always 7010; the compose var maps the host side). |
| `RAG_API_BIND` | `0.0.0.0` | Listen address. In compose this variable is the **host** publish address and defaults to `127.0.0.1`. |
| `RAG_API_KEY` | *(empty)* | When set, required on every request. |
| `RAG_API_INGEST_DIRS` | *(empty)* | Roots the server-side directory-ingest endpoint may read. Empty disables that endpoint. |

The service runs inside the Talos process but listens on its own port. That is
deliberate: the dense embedder, the sparse embedder and the Qdrant clients are
cached per process, so a separate process would double the memory for nothing.
The HTTP contract is the only coupling, so moving it into its own container
later is a compose change, not a refactor.
