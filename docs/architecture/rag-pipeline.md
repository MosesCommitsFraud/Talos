# RAG pipeline

Talos answers questions over your own documents using a **hybrid retrieval** pipeline
built on [Haystack](https://haystack.deepset.ai/) and [Qdrant](https://qdrant.tech/).
"Hybrid" means every query runs through both a **dense** (semantic) embedder and a
**sparse** (BM25-style keyword) embedder, and the two result sets are fused before an
optional cross-encoder **reranker** picks the final passages.

The implementation lives in a small cluster of modules:

| Module | Role |
|--------|------|
| `src/rag_vector.py` | `VectorRAG` — the engine: store setup, ingestion, hybrid search, reranking |
| `src/rag_manager.py` | `RAGManager` — thin stable wrapper delegating to `VectorRAG` |
| `src/rag_singleton.py` | Process-wide shared `VectorRAG` instance |
| `src/rag_worker.py` | Redis/RQ background jobs for directory & file ingestion |
| `src/document_processor.py` | File → text extraction (text, PDF, Office, image VL) |
| `src/embeddings.py` | Embedding client(s): HTTP endpoint + local FastEmbed fallback |
| `mcp_servers/rag_server.py` | Exposes RAG search to the agent as an MCP tool |
| `routes/rag_routes.py` | HTTP API for indexing, search, jobs, and diagnostics |

## Ingestion (writing to the index)

Documents are ingested asynchronously so large directories don't block a request.
`routes/rag_routes.py` enqueues a job; `src/rag_worker.py` runs it on a Redis/RQ worker
and streams progress back through Redis snapshots.

```mermaid
flowchart LR
  A[Upload / pick directory] --> B[rag_routes<br/>enqueue job]
  B --> C[(Redis + RQ)]
  C --> D[rag_worker<br/>ingest_directory_job]
  D --> E[VectorRAG.index_personal_documents]
  E --> F[document_processor<br/>extract text]
  F --> G[Structure-aware chunker<br/>sections into passages]
  G --> H[dense + sparse<br/>document embedders]
  H --> I[(Qdrant collection)]
  D -. progress snapshots .-> C
```

Step by step:

1. **Enqueue** — `start_index_directory` / `start_index_files` push a job onto the RQ
   queue (`src/rag_worker.py`). The API returns a job id immediately.
2. **Walk & extract** — `VectorRAG.index_personal_documents` walks the directory,
   filters by extension, and calls `document_processor` to turn each file into text.
   PDFs, Office docs, and images (via a vision-language model) are all supported.
3. **Chunk** — sections are cut into passages by the one chunker every format shares.
4. **Embed** — each passage is embedded by **both** the dense document embedder and the
   sparse document embedder.
5. **Upsert** — passages + vectors + metadata (`source`, `filename`, `owner`, `type`, …)
   are written to the Qdrant collection.

Progress and cancellation are cooperative: the worker periodically writes a snapshot to
Redis (`_progress_saver`) and checks a cancel flag, so the UI can show a live percentage
and stop a run mid-flight.

### Ingest guards

Between extraction and chunking, two guards run on the extracted text (heuristics
ported from [opendataloader-pdf](https://github.com/opendataloader-project/opendataloader-pdf)):

- **Hidden-text filter** (`src/pdf_hidden_text.py`, on by default,
  `PDF_HIDDEN_TEXT_FILTER=false` to disable) — scans PDFs for text a human never sees
  (invisible render mode, white-on-white / low contrast against the rendered page,
  zero-size fonts, off-page placement) and strips it from the extracted text before it
  reaches the index or chat context. This closes the classic PDF prompt-injection
  channel. Also applied to chat attachments in `src/document_processor.py`.
- **PII redaction** (`src/ingest_redaction.py`, opt-in) — replaces emails,
  phone/card/account numbers, IPs, MACs, and URLs with typed placeholders before
  embedding. Deliberately coarse; enable for HR/customer corpora, not engineering
  ones. Toggled globally in **Settings → RAG → PII redaction** (bridged to
  `RAG_REDACT_PII`), and overridable **per upload** via the redaction selector next
  to the upload button — the choice is stamped into each file's `redact_pii`
  metadata and wins over the global toggle in either direction.

The PDF VLM lane's per-page triage (`src/pdf_page_triage.py`) also picks up
vector-drawn charts/diagrams (path objects, no raster image) and wide chart-shaped
images, in addition to the original image-area rule (`PDF_VLM_PAGE_RATIO`).
The vector/wide rules only add pages to the vision pass *on top of* Docling text;
solely raster-dominant pages (the original rule) count toward the doc-level
"mostly image" classification (`PDF_VLM_DOC_RATIO`) that switches a file to
VLM-only ingestion — and even there, Docling text is kept whenever any page
transcription comes back empty. Multimodal VLM calls (page transcriptions,
figure/image captions) run serially by default (`PDF_VLM_CONCURRENCY`, default 1)
because parallel image requests can OOM-kill the shared vLLM server; text-only
ingest calls keep their own knob (`RAG_INGEST_CONCURRENCY`, default 4).

## Retrieval (answering a query)

`VectorRAG.search()` (`src/rag_vector.py:361`) is the read path:

```mermaid
flowchart LR
  Q[User query] --> P{RAG_QUERY_PREFIX?}
  P -->|dense| DE[dense query embedder]
  P -->|sparse| SE[sparse query embedder]
  DE --> HR[Qdrant hybrid retriever<br/>top_k = candidate_k]
  SE --> HR
  HR --> FIL[owner / scope filters]
  FIL --> RR[reranker<br/>cross-encoder]
  RR --> TOP[top-k passages → answer]
```

Key behaviours worth knowing:

- **Candidate over-fetch.** `search` fetches `candidate_k` candidates from Qdrant, then
  reranks down to `k`. Callers pass the `candidate_top_k` setting (default 20). Rerank time
  grows with the number and length of the chunks, and concurrent calls queue: on
  Qwen3-Reranker-4B, 40 chunks of 3,000 characters took 8 s alone and 24 s with three at once.
- **Asymmetric query prefix.** When `RAG_QUERY_PREFIX` is set (e.g. for Qwen3-Embedding),
  it is prepended to the **dense query only** — documents are embedded without it, and the
  sparse/BM25 side always uses the raw query terms.
- **Hybrid fusion.** Dense and sparse results are fused by Qdrant's hybrid retriever
  before reranking.
- **Reranking is optional.** `_rerank` calls an external reranker if `RERANK_URL` is set;
  otherwise the fused similarity order is returned as-is.
- **A failed rerank doesn't fail the search.** After an error or the 180 s timeout, `search`
  returns the fused order. Each hit then carries `rerank_error`, the test search shows it, and
  the RAG console reports failures of the last hour from `GET /api/rag/rerank-health`.
- **Qwen3 rerankers need a server-side template.** vLLM applies a prompt template on
  `/v1/rerank` only when started with `--chat-template`. Without it, query and passage are
  concatenated and the scores are close to meaningless, with no error anywhere. Use
  `examples/pooling/score/template/qwen3_vl_reranker.jinja` from the vLLM repository (or
  `qwen3_reranker.jinja` for the text-only model). `python scripts/check_reranker.py --url
  <rerank-url> --compare` reports whether the template is active and checks the order on
  fixed German and English cases.
- **Multi-tenant filtering.** `owner`, `scope`, and `exclude_scopes` become Qdrant
  filters so users only retrieve their own (or in-scope) passages.

## How the agent uses it

During chat, retrieval is exposed two ways:

- As an **MCP tool** (`mcp_servers/rag_server.py`) the agent loop can call when it decides
  it needs context.
- Directly via `routes/rag_routes.py` for explicit "search my documents" UI actions; the
  `RagSources` component (`web/src/components/RagSources.tsx`) renders the cited passages.

Within a turn, a few rules keep lookups from running in circles:

- **An empty search says why.** `ChatProcessor.last_miss` tells a failed search
  (`engine_error`) from passages below the relevance bar (`below_threshold`) and an empty
  index (`no_candidates`). Only a real miss lets the model say that nothing is stored. The
  key terms are then looked up literally on the server, and the hits go into the tool result.
- **Each passage comes once.** A chunk this conversation already holds this turn comes back
  as its citation number instead of its text. Compaction and trimming reset this, and a
  subagent keeps its own record because it doesn't share its parent's messages.
- **The model decides when to stop looking.** A search that only finds passages it already
  has gets their citation numbers back (see above), so it can see that rewording brings
  nothing new. There is no forced stop for reworded searches any more: the rule that made
  the model answer after three rounds without a new passage never fired in the model tests
  of November 2026 (707 answers) and was removed.
- **Two checks can judge the result** (`src/rag_gates.py`), set with `sufficiency_gate` and
  `grounding_gate`. `sufficiency_gate` asks whether the passages cover the question,
  `grounding_gate` whether the answer says more than its sources. `off` skips the check,
  `shadow` judges in the background and only records the verdict, and `on` waits for it: the
  model hears what is missing, the reader gets a note below the answer. The grounding check
  is on by default and uses the model that answered; a 4B helper model flagged a third of
  sound answers in testing. The sufficiency check is off by default and uses the utility
  model, where the same 4B model called about half of the sound retrievals incomplete.
  `GET /api/rag/gate-verdicts` lists the latest verdicts.

`grep_knowledge` treats spelling variants as the same term (`src/rag_term_match.py`): "Strg+M"
finds "Strg + M", "Uebersetzen" finds "Übersetzen". If the phrase occurs nowhere, it falls back
to chunks holding all its words and says so.

## Configuration

RAG is driven entirely by environment variables (see `.env.example`):

| Variable | Purpose |
|----------|---------|
| `QDRANT_URL` / `QDRANT_API_KEY` | Qdrant connection. **RAG is disabled if `QDRANT_URL` is unset.** |
| `EMBEDDING_URL` / `EMBEDDING_MODEL` / `EMBEDDING_API_KEY` | Dense embedding endpoint |
| `RAG_SPARSE_MODEL` | Sparse (BM25-style) model for the keyword side |
| `RAG_QUERY_PREFIX` | Optional instruction prefix for the dense query |
| `RERANK_URL` / `RERANK_MODEL` / `RERANK_API_KEY` | Optional cross-encoder reranker |
| `FASTEMBED_MODEL` / `FASTEMBED_CACHE_PATH` | Local FastEmbed fallback embedder |

!!! note "Dimension safety"
    On startup `VectorRAG` probes the embedding dimension with the **same** dense embedder
    used for ingestion and search, and fails loudly if the endpoint is unreachable —
    rather than silently falling back to a different-sized local model and creating a
    Qdrant dimension mismatch.

## Diagnostics

### Structured chunks and safe reindexing

Every lane reduces a file to sections, and one chunker (`rag_structure.split_documents`)
cuts them, so a chapter is cut alike whether it came from Docling's JSON, from Markdown,
a VLM transcript or MarkItDown. The default maximum is 4,000 characters including
overlap (default 200). Settings saved earlier keep the value they were saved with.

- **Sections are the boundaries.** Headings start a section. A chapter title with no
  text of its own opens the section after it instead of becoming a chunk of its own;
  a heading directly above a table stays on the table.
- **Long sections** are cut into even parts at the strongest boundary near each even
  cut point: paragraph, then sentence or line, clause, word.
- **Overlap** repeats whole sentences, and only where text was cut apart. A paragraph
  boundary, or a sentence too long for the overlap, starts the next chunk cleanly.
- **PDF pages are provenance, not boundaries.** A chapter runs across a page break, and
  each chunk records the pages of its own text (`page`, `pages`). A paragraph that layout
  analysis tore apart mid-sentence is rejoined. Slides, sheets, code symbols and timed
  segments are real units and stay apart.
- **Tables** repeat their header when split across chunks. Oversized rows can continue
  across chunks; an oversized header is split without repetition.

Docling reads PDFs with a flat heading level, so a numbered title ("2.1 Kosten") gets its
level from the number; unnumbered PDF headings stay flat, which affects the section path
but not the cuts. When Docling fails or reads nothing from a format MarkItDown knows,
MarkItDown's Markdown takes over.

Changing this bumps `DERIVE_VERSION`: stored documents are re-derived on their next
re-index, reusing cached vision and ASR output.

Per-base pipeline settings override environment fallbacks:

| Setting | Environment fallback | Default |
|---------|----------------------|---------|
| `max_context_chars` | none | 18000 |
| `chunk_max_chars` | `RAG_MAX_CHUNK_CHARS` | 4000 |
| `chunk_overlap_chars` | `RAG_CHUNK_OVERLAP_CHARS` | 200 |
| `context_window` | `RAG_CONTEXT_WINDOW` | 1 |
| `parent_max_chars` | `RAG_PARENT_MAX_CHARS` | 12000 |
| `expand_to_parent_enabled` | `EXPAND_TO_PARENT_ENABLED` | disabled |
| `embedding_tokenizer` | `RAG_EMBEDDING_TOKENIZER` | unset |
| `embedding_max_tokens` | `RAG_EMBEDDING_MAX_TOKENS` | 0 |

Token enforcement is optional and requires the tokenizer matching the embedding
endpoint. It counts the complete embedding input, including enrichment and special
tokens, and splits further if needed. A finite tokenizer limit is respected even
when the configured limit is larger. Without a finite tokenizer limit, set an
explicit maximum. Metadata that alone exhausts the budget produces an error.
The character limit alone does not guarantee compatibility with every model.
Rerankers often have smaller windows than embedders. When one document exceeds the
window and the endpoint answers 400, the batch is retried with
`truncate_prompt_tokens`, so that document is scored by its start and the others
keep their reranking. An endpoint that cannot truncate falls back to hybrid order.

When expansion is enabled, Haystack's SentenceWindowRetriever adds nearby pieces
of the same section after retrieval. It does not boost unrelated adjacent chapters.
Chat and MCP retain the complete matching chunk before adding neighbors, deduplicate
shared chunks, and cite the pages actually included within their context budgets.
Legacy chunks without version/section metadata need reindexing to gain this behavior.

File reindexing stages and verifies a new generation before activating it, then
removes old chunks. Failed writes retain the previous searchable generation.
The generation manifest in `<persist_directory>/generations/` is part of the index:
all application processes must share this directory, and backups/restores must
include it together with Qdrant. This publication boundary covers the text collection;
the separate pixel-vector collection retains its existing lifecycle.
Large-corpus filter overhead and multi-process deployment require load validation.

### Document register and parse cache

`src/rag_documents.py` keeps one row per *document* (Qdrant only knows chunks) in
`<persist_directory>/documents.sqlite3`, shared by the app and the ingest worker:

- **Identity.** `doc_id` is derived from the logical path, owner and scope. For
  uploads the logical path is the original file name (the stored copy carries a
  random suffix); for directory ingest it is the absolute path. Case, slashes and
  Unicode normalisation don't matter. Chunks carry `doc_id`, `logical_path`,
  `content_sha256` and `doc_version`, and a generation publication replaces by
  `doc_id`, so a new version retires the old chunks even from another file path.
- **What a file costs.** Before parsing, the file is hashed (SHA-256). Same hash +
  same pipeline fingerprint → *unchanged*, nothing runs. An upload whose bytes
  already exist under another name → *duplicate*, recorded but not indexed again;
  it is indexed in its own right when the original is deleted or changed. New
  bytes under the same logical path → *new version*. A failed new version leaves
  the previous one searchable.
- **Versions.** Each version is recorded with hash, size and chunk count; the last
  `RAG_KEEP_VERSIONS` (default 3) stored upload files are kept and can be restored
  from the document's detail view.
- **Replace.** An uploaded document can be replaced by any other file
  (`POST /api/rag/documents/replace`): the worker indexes the new file first and
  deletes the old document only after that succeeded. Documents from an indexed
  directory are replaced in the directory instead.
- **Duplicates.** Besides the file hash, every parsed document gets a
  `text_sha256` over its normalised text (case, whitespace and punctuation folded;
  vision captions left out; at least 200 characters). A new upload with the same
  bytes *or* the same text as an indexed document is recorded as a duplicate — the
  text case is found after parsing but before embedding. The document list reports
  `duplicate_count` (copies sharing bytes or text, transitively), computed at read
  time, and the UI can filter by it. Edited copies are not detected.
- **Folders.** A folder uploaded from the browser keeps each file's path inside it
  as the logical path (`Projekte/Nord/Protokoll.docx`), so equal names in
  different folders are different documents.
- **Tombstones.** A directory sync removes documents whose file is gone from disk;
  deleted documents keep a `deleted` row.
- **Parse cache.** Docling/VLM/ASR output is stored under
  `<persist_directory>/parse_cache/` by content hash + lane fingerprint, so changing
  chunking, enrichment or the embedding model re-derives without re-running
  OCR/VLM/ASR. A parse that lost VLM pages or ASR segments to endpoint errors is
  kept for that run, reported as a warning on the document, and never cached.
  *Re-parse* in the UI bypasses the cache; *Rebuild index* clears it.
- **Existing indexes.** Documents indexed before the register show up as
  unregistered; *Adopt* (worker job, `POST /api/rag/register/sync`) hashes their
  files and writes `doc_id` into the existing chunks without re-embedding. Several
  old uploads with the same name are never merged: the newest keeps the plain name.

Back up `documents.sqlite3` together with Qdrant and the generation manifests.

### Formats and extraction lanes

`src/rag_formats.py` covers what Docling does not read directly:

| Input | Handling |
|-------|----------|
| `.zip` | Unpacked (limits: `RAG_ARCHIVE_MAX_MEMBERS`, `RAG_ARCHIVE_MAX_BYTES`, 3 levels deep; no path traversal, no encrypted archives). Every member is a document with logical path `Archive.zip/dir/file`; the archive is listed with status `container`. |
| `.eml`, `.msg` | The mail text (subject, sender, recipients, date, body) is a document; attachments are unpacked like archive members. `.msg` needs the optional `extract-msg` package. |
| `.doc`, `.ppt`, `.rtf` | Converted with LibreOffice (headless) to DOCX/PPTX, then the usual Office lanes. LibreOffice is installed with `INSTALL_OPTIONAL=true`. |
| `.docm`, `.pptm`, `.xlsm` | Read as DOCX/PPTX/XLSX. |
| `.srt`, `.vtt` | ~60-second timed segments, like ASR output. |
| anything else | Text when the file reads as text, otherwise MarkItDown; a binary file is never indexed as characters. |

Re-uploading a container works like any document: unchanged members are skipped,
changed ones get a new version, members missing from the new upload are removed,
and deleting the container deletes its members. Unpacked files live in
`data/personal_uploads/_extracted/<doc_id>/`.

Transcription (ASR), keyframes, vision transcription of image-bearing documents and
the AST code lane have a mode: **auto** (default) runs the lane once the endpoint it
needs is configured, **on**/**off** pin it. Settings saved before modes keep
"on" for lanes that were on; lanes that were off are "auto". Enrichment that costs a
model call per chunk (contextual blurbs, keywords/questions, pixel vectors) stays
opt-in.

### Keyword-search language

The BM25 side stems and drops stopwords in the knowledge base's language
(registry `language`, e.g. `de` → German Snowball). Query and stored vectors must
use the same stemmer, so each collection records the language its sparse vectors
were built with (`collection_meta.sparse_language` in the register); search and
ingest use that one. Collections that existed before this was per base are
recorded as English. When the configured language differs, the content view shows
a *Rebuild* action (`POST /api/rag/sparse/rebuild`, worker job) that re-encodes only
the sparse vectors in place — no parsing, no dense embedding — and then switches
the recorded language. Only `Qdrant/bm25` takes a language; other sparse models
ignore it.

### Access

A knowledge base is open to all users or restricted to selected users (registry
`access: {"restricted", "users"}`); admins always have access. Chat injection,
`search_knowledge`, `list/read/grep_knowledge` and public MCP (per token owner)
only reach bases the user may access, and a caller without a known user never
reaches a restricted base. The admin `/api/rag/*` routes and the external REST API
(`src/rag_api.py`, its own key) are not user-scoped; figure assets served by
`/api/personal/rag-asset` are not either.

Validation includes real HTML, DOCX and CSV files through Docling-Haystack, a local
Qdrant store, a local tokenizer, interrupted writes, and Chat/MCP budget regressions.
`python -m scripts.rag_structure_smoke_eval` offers a synthetic BM25 comparison.
In the three-question fixture, fixed-width chunks included complete evidence for
2/3 questions, section chunks for 3/3, and section chunks with neighbors for 3/3.
Mean context lengths were 4000, 1250 and 7273 characters respectively. This is a
structural smoke check, not a historical Talos benchmark or production quality claim;
neighbors increase context cost without improving this fixture's evidence coverage.
Use `scripts/rag_eval.py` against a representative deployed corpus before changing
retrieval defaults. `scripts/rag_e2e.py` runs whole turns through the agent loop and reports
rounds, tool calls, tokens and seconds next to whether the answer was right. Real PDF/OCR service validation and production reindexing remain
deployment steps; no production index is migrated automatically by these changes.

`VectorRAG.get_stats()` and `src/rag_worker.diagnostics()` surface health, document
counts, the active backend, and the last error. These are exposed through
`routes/rag_routes.py` and `routes/diagnostics_routes.py` for the Settings → RAG screen.
