import os
from datetime import datetime
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from core.middleware import require_admin
from src.rag_gates import (
    DEFAULT_GROUNDING_GATE,
    DEFAULT_NUMBER_GATE,
    DEFAULT_SUFFICIENCY_GATE,
    gate_mode,
    recent_verdicts,
)
from src.rag_structure import (
    DEFAULT_CANDIDATE_TOP_K,
    DEFAULT_CHUNK_MAX_CHARS,
    DEFAULT_CONTEXT_MAX_CHARS,
)
from src.settings import load_settings, save_settings


def original_file_response(source: str, indexed_documents: list[dict]):
    """FileResponse for an indexed document's untouched original file.

    ``indexed_documents`` is the authoritative allow-list (whatever
    ``list_documents`` returned for the relevant scope): only a path that is
    actually in the index can be served, so the caller-supplied ``source``
    never reaches the filesystem unchecked. Shared with the SQL knowledge
    routes, whose files are the same kind of scoped RAG upload.
    """
    from fastapi.responses import FileResponse

    known = next((d for d in indexed_documents if d.get("source") == source), None)
    if not known:
        raise HTTPException(404, "Not an indexed document")
    path = os.path.abspath(str(source))
    if not os.path.isfile(path):
        raise HTTPException(
            404,
            "The original file is no longer on disk — only the indexed text is "
            "available (use the ingest dump instead).",
        )
    fname = str(known.get("filename") or os.path.basename(path) or "document")
    # RFC 5987 filename* so non-ASCII upload names survive the header.
    return FileResponse(
        path,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(fname)}"},
    )


def _strip_chunk_overlap(previous: str, current: str, max_overlap: int = 2000) -> str:
    """Drop the head of `current` that repeats the tail of `previous`.

    Consecutive chunks share `chunk_overlap_chars` of text so a sentence cut at
    a boundary stays retrievable; stitched back together that overlap would
    appear twice. Short matches (< 20 chars) are coincidence, not overlap."""
    limit = min(len(previous), len(current), max_overlap)
    for k in range(limit, 19, -1):
        if previous.endswith(current[:k]):
            return current[k:].lstrip()
    return current


def clean_document_text(chunks: list[dict]) -> str:
    """The indexed text of one document, reassembled like the original.

    No dump header, chunk headings, situating context or keyword enrichment,
    and no figure descriptions (those are the ingest's words, not the
    document's) — only the document's own text in page/sequence order.

    Chunks of one section rejoin by their source offsets, so a paragraph that was
    cut comes back whole. Chunks without offsets fall back to matching the overlap."""
    parts: list[str] = []
    prev_section = prev_end = None
    for c in chunks:
        if c.get("modality") == "figure":
            continue
        meta = c.get("metadata") or {}
        section = meta.get("section_id")
        start = meta.get("split_idx_start")
        text = c.get("content") or ""
        if (
            parts
            and section
            and section == prev_section
            and start is not None
            and prev_end is not None
            and start <= prev_end
        ):
            parts[-1] += text[max(prev_end - start, meta.get("repeated_header_chars") or 0) :]
        else:
            # Unstripped: the next chunk's offsets count this one's whitespace.
            if parts and text.strip():
                kept = _strip_chunk_overlap(parts[-1].rstrip(), text.strip())
                text = text if kept == text.strip() else kept
            if text.strip():
                parts.append(text)
        prev_section, prev_end = section, meta.get("source_end")
    return "\n\n".join(part.strip() for part in parts) + "\n"


class RagPipelineConfig(BaseModel):
    enabled: bool = True
    provider: str = "internal"
    external_url: str = ""
    external_api_key: str = ""
    external_dataset_id: str = ""
    external_top_k: int = 5
    embedding_url: str = ""
    embedding_model: str = ""
    qdrant_url: str = ""
    qdrant_api_key: str = ""
    rerank_url: str = ""
    rerank_model: str = ""
    rerank_api_key: str = ""
    sparse_model: str = ""
    chat_top_k: int = 5
    search_top_k: int = 5
    candidate_top_k: int = DEFAULT_CANDIDATE_TOP_K
    similarity_threshold: float = 0.0
    rerank_min_score: float = 0.30
    max_context_chars: int = DEFAULT_CONTEXT_MAX_CHARS
    query_prefix: str = ""
    context_prompt: str = ""
    # Auto-inject retrieved context into the prompt on every RAG/Full-Knowledge
    # turn (the historical behaviour). When off, knowledge reaches the model
    # only when it calls `search_knowledge` itself — which keeps a contentless
    # follow-up ("alle drei") from having unrelated chunks prefixed onto it.
    auto_inject_enabled: bool = True
    # Advanced — opt-in audio/video transcription lane (off by default).
    video_asr_enabled: bool = False
    video_asr_url: str = ""
    # Empty = whichever model the server has (src/speech_model.py).
    video_asr_model: str = ""
    # ASR language: a code/name pins recognition; "auto" lets the model detect
    # (better for code-switched audio). Optional context biases domain terms.
    video_asr_language: str = "auto"
    video_asr_prompt: str = ""
    # Opt-in LLM cleanup of the ASR transcript (fixes English terms); uses the
    # ingest LLM endpoint (llm_url/llm_model).
    video_asr_correct_enabled: bool = False
    # Opt-in video keyframe lane: crop to the VLM-detected shared-desktop
    # region and index scene-change keyframes (needs vlm_url).
    video_frames_enabled: bool = False
    # "auto" | "on" | "off" per extraction lane; empty = derive from the boolean.
    video_asr_mode: str = ""
    video_frames_mode: str = ""
    pdf_vlm_mode: str = ""
    code_lane_mode: str = ""
    video_frames_interval_sec: int = 8
    video_frames_max: int = 300
    # Advanced — opt-in pixel image embedding lane (off by default).
    image_pixel_enabled: bool = False
    image_embed_url: str = ""
    image_embed_model: str = ""
    # Advanced — opt-in tree-sitter AST code chunking (off by default).
    code_lane_enabled: bool = False
    # Advanced — conversation-aware query rewrite before retrieval. On by
    # default, matching chat_processor._maybe_rewrite_query.
    query_rewrite_enabled: bool = True
    # "off" | "shadow" | "on", see src/rag_gates.py.
    sufficiency_gate: str = DEFAULT_SUFFICIENCY_GATE
    grounding_gate: str = DEFAULT_GROUNDING_GATE
    number_gate: str = DEFAULT_NUMBER_GATE
    # Advanced — ingest-time Contextual Retrieval + the LLM endpoint it uses.
    contextual_retrieval_enabled: bool = False
    llm_url: str = ""
    llm_model: str = ""
    # Advanced — per-page VLM transcription for image-heavy PDFs (slide decks,
    # screenshots). Renders each page to an image and asks a vision model to
    # transcribe it to Markdown, so screenshot content becomes searchable text.
    pdf_vlm_enabled: bool = False
    vlm_url: str = ""
    vlm_model: str = ""
    # Output language for VLM figure captions ("" / "auto" = let the model
    # infer). The caption is a figure's only searchable text, so it must be
    # written in the language users actually search in.
    caption_language: str = ""
    # Advanced — redact PII (emails, phones, card/account numbers, IPs, URLs)
    # from extracted text before chunks are embedded and indexed. Off by
    # default: local deployments usually want this data searchable. Can be
    # overridden per upload (see routes/personal_routes.py upload endpoint).
    redact_pii_enabled: bool = False
    # Advanced — auto keyword/question generation per chunk (0 = off).
    auto_keywords_n: int = 0
    auto_questions_n: int = 0
    # Advanced — small-to-big: inject the matched chunk's whole section.
    expand_to_parent_enabled: bool = False
    parent_max_chars: int = 12000
    chunk_max_chars: int = DEFAULT_CHUNK_MAX_CHARS
    chunk_overlap_chars: int = 200
    context_window: int = 1
    embedding_tokenizer: str = ""
    embedding_max_tokens: int = 0


class RagBaseCreate(BaseModel):
    """A new knowledge base. `id` is derived from the name when left empty and
    is immutable afterwards — external callers address bases by it."""

    name: str
    description: str = ""
    language: str = ""
    id: str = ""


class RagBaseUpdate(BaseModel):
    """Base metadata and chat participation; omitted fields stay unchanged."""

    name: str | None = None
    description: str | None = None
    language: str | None = None
    chat_enabled: bool | None = None
    # {"restricted": bool, "users": [...]} — who may retrieve from this base.
    access: dict | None = None
    # Mini RAGs only: the database from Integrations this one belongs to.
    connection_id: str | None = None


class RagBaseConfigUpdate(BaseModel):
    """Per-knowledge-base pipeline settings.

    ``config`` is the full config the client is showing; ``inherit`` names the
    keys it wants to hand back to the global defaults. Sending the whole config
    keeps the payload identical in shape to the global settings PUT, so the UI
    can reuse one form for both.
    """

    config: RagPipelineConfig
    inherit: list[str] = []


class RagEndpointTest(BaseModel):
    """One endpoint probe from the settings UI. `api_key` may be empty even
    when a key is saved (keys are never echoed to the client), so the route
    falls back to the stored key for that kind."""

    kind: str
    url: str = ""
    model: str = ""
    api_key: str = ""
    dataset_id: str = ""


def _clamp_k(value: int, default: int = 5) -> int:
    try:
        return max(1, min(int(value), 20))
    except Exception:
        return default


def _clamp_candidate_k(value: int, default: int = DEFAULT_CANDIDATE_TOP_K) -> int:
    try:
        return max(1, min(int(value), 100))
    except Exception:
        return default


def _clamp_aux(value, default: int = 0) -> int:
    """0–20, where 0 = off (unlike _clamp_k which forces a minimum of 1)."""
    try:
        return max(0, min(int(value), 20))
    except Exception:
        return default


def _clamp_float(value, default: float, lo: float = 0.0, hi: float = 1.0) -> float:
    try:
        return round(max(lo, min(float(value), hi)), 4)
    except Exception:
        return default


def _clamp_chars(value, default: int = DEFAULT_CONTEXT_MAX_CHARS) -> int:
    try:
        return max(500, min(int(value), 100000))
    except Exception:
        return default


def _modes(body) -> dict:
    """Validated lane modes, plus the legacy booleans (= mode "on") for readers
    that predate modes."""
    from src.rag_config import LANE_MODES, LANES

    out = {}
    for lane, flag in LANES.items():
        mode = str(getattr(body, f"{lane}_mode", "") or "").strip().lower()
        if mode not in LANE_MODES:
            mode = "on" if getattr(body, flag, False) else "auto"
        out[f"{lane}_mode"] = mode
        out[flag] = mode == "on"
    return out


def _normalize(body, current: dict) -> dict:
    """Validate + clamp a submitted pipeline config into its stored shape.

    Shared by the global settings and the per-knowledge-base overrides so both
    surfaces clamp identically. ``current`` supplies the secrets, which are
    never echoed to a client and therefore come back empty on save.
    """
    return {
        "enabled": bool(body.enabled),
        "provider": (body.provider or "internal").strip().lower(),
        "external_url": body.external_url.strip(),
        "external_api_key": body.external_api_key or current.get("external_api_key", ""),
        "external_dataset_id": body.external_dataset_id.strip(),
        "external_top_k": _clamp_k(body.external_top_k),
        "embedding_url": body.embedding_url.strip(),
        "embedding_model": body.embedding_model.strip(),
        "qdrant_url": body.qdrant_url.strip(),
        "qdrant_api_key": body.qdrant_api_key or current.get("qdrant_api_key", ""),
        "rerank_url": body.rerank_url.strip(),
        "rerank_model": body.rerank_model.strip(),
        "rerank_api_key": body.rerank_api_key or current.get("rerank_api_key", ""),
        "sparse_model": body.sparse_model.strip(),
        "chat_top_k": _clamp_k(body.chat_top_k),
        "search_top_k": _clamp_k(body.search_top_k),
        "candidate_top_k": _clamp_candidate_k(body.candidate_top_k),
        "similarity_threshold": _clamp_float(body.similarity_threshold, 0.0),
        "rerank_min_score": _clamp_float(body.rerank_min_score, 0.30),
        "max_context_chars": _clamp_chars(body.max_context_chars),
        "query_prefix": body.query_prefix.strip(),
        "context_prompt": body.context_prompt.strip(),
        "auto_inject_enabled": bool(body.auto_inject_enabled),
        "video_asr_enabled": bool(body.video_asr_enabled),
        "video_asr_url": body.video_asr_url.strip(),
        "video_asr_model": body.video_asr_model.strip(),
        "video_asr_language": (body.video_asr_language or "auto").strip(),
        "video_asr_prompt": body.video_asr_prompt.strip(),
        "video_asr_correct_enabled": bool(body.video_asr_correct_enabled),
        "image_pixel_enabled": bool(body.image_pixel_enabled),
        "image_embed_url": body.image_embed_url.strip(),
        "image_embed_model": body.image_embed_model.strip(),
        "code_lane_enabled": bool(body.code_lane_enabled),
        "query_rewrite_enabled": bool(body.query_rewrite_enabled),
        "sufficiency_gate": gate_mode(
            {"sufficiency_gate": body.sufficiency_gate}, "sufficiency_gate"
        ),
        "grounding_gate": gate_mode({"grounding_gate": body.grounding_gate}, "grounding_gate"),
        "number_gate": gate_mode({"number_gate": body.number_gate}, "number_gate"),
        "contextual_retrieval_enabled": bool(body.contextual_retrieval_enabled),
        "llm_url": body.llm_url.strip(),
        "llm_model": body.llm_model.strip(),
        "pdf_vlm_enabled": bool(body.pdf_vlm_enabled),
        "vlm_url": body.vlm_url.strip(),
        "vlm_model": body.vlm_model.strip(),
        "caption_language": body.caption_language.strip(),
        "redact_pii_enabled": bool(body.redact_pii_enabled),
        "auto_keywords_n": _clamp_aux(body.auto_keywords_n),
        "auto_questions_n": _clamp_aux(body.auto_questions_n),
        "expand_to_parent_enabled": bool(body.expand_to_parent_enabled),
        "parent_max_chars": max(0, min(int(body.parent_max_chars or 12000), 20000)),
        "chunk_max_chars": max(1000, min(int(body.chunk_max_chars), 20000)),
        "chunk_overlap_chars": max(0, min(int(body.chunk_overlap_chars), 999)),
        "context_window": max(0, min(int(body.context_window), 10)),
        "embedding_tokenizer": body.embedding_tokenizer.strip(),
        "embedding_max_tokens": max(0, min(int(body.embedding_max_tokens), 1000000)),
        # Were accepted by the model but never stored, so the keyframe toggle
        # silently reset on every save.
        "video_frames_interval_sec": max(1, min(int(body.video_frames_interval_sec or 8), 600)),
        "video_frames_max": max(1, min(int(body.video_frames_max or 300), 5000)),
        **_modes(body),
    }


_LANE_NAMES = ("video_asr", "video_frames", "pdf_vlm", "code_lane")


def _lane_mode(cfg: dict, lane: str) -> str:
    from src.rag_config import lane_mode

    return lane_mode(cfg, lane)


def _lane_status(cfg: dict) -> dict:
    from src.rag_config import lane_status

    return lane_status(cfg)


def _public(cfg: dict) -> dict:
    return {
        "enabled": bool(cfg.get("enabled", True)),
        "provider": str(cfg.get("provider") or "internal").strip().lower(),
        "external_url": cfg.get("external_url", ""),
        "external_api_key_set": bool(cfg.get("external_api_key")),
        "external_dataset_id": cfg.get("external_dataset_id", ""),
        "external_top_k": _clamp_k(cfg.get("external_top_k", 5)),
        "embedding_url": cfg.get("embedding_url", ""),
        "embedding_model": cfg.get("embedding_model", ""),
        "qdrant_url": cfg.get("qdrant_url", ""),
        "qdrant_api_key_set": bool(cfg.get("qdrant_api_key")),
        "rerank_url": cfg.get("rerank_url", ""),
        "rerank_model": cfg.get("rerank_model", ""),
        "rerank_api_key_set": bool(cfg.get("rerank_api_key")),
        "sparse_model": cfg.get("sparse_model", ""),
        "chat_top_k": _clamp_k(cfg.get("chat_top_k", 5)),
        "search_top_k": _clamp_k(cfg.get("search_top_k", 5)),
        "candidate_top_k": _clamp_candidate_k(cfg.get("candidate_top_k", DEFAULT_CANDIDATE_TOP_K)),
        "similarity_threshold": _clamp_float(cfg.get("similarity_threshold", 0.0), 0.0),
        "rerank_min_score": _clamp_float(cfg.get("rerank_min_score", 0.30), 0.30),
        "max_context_chars": _clamp_chars(cfg.get("max_context_chars", DEFAULT_CONTEXT_MAX_CHARS)),
        "query_prefix": cfg.get("query_prefix", ""),
        "context_prompt": cfg.get("context_prompt", ""),
        "auto_inject_enabled": bool(cfg.get("auto_inject_enabled", True)),
        "video_asr_enabled": bool(cfg.get("video_asr_enabled", False)),
        "video_asr_url": cfg.get("video_asr_url", ""),
        "video_asr_model": cfg.get("video_asr_model", ""),
        "video_asr_language": cfg.get("video_asr_language", "auto") or "auto",
        "video_asr_prompt": cfg.get("video_asr_prompt", ""),
        "video_asr_correct_enabled": bool(cfg.get("video_asr_correct_enabled", False)),
        "image_pixel_enabled": bool(cfg.get("image_pixel_enabled", False)),
        "image_embed_url": cfg.get("image_embed_url", ""),
        "image_embed_model": cfg.get("image_embed_model", ""),
        "code_lane_enabled": bool(cfg.get("code_lane_enabled", False)),
        # Same default as the chat path, so the form shows what actually runs.
        "query_rewrite_enabled": bool(cfg.get("query_rewrite_enabled", True)),
        "sufficiency_gate": gate_mode(cfg, "sufficiency_gate"),
        "grounding_gate": gate_mode(cfg, "grounding_gate"),
        "number_gate": gate_mode(cfg, "number_gate"),
        "contextual_retrieval_enabled": bool(cfg.get("contextual_retrieval_enabled", False)),
        "llm_url": cfg.get("llm_url", ""),
        "llm_model": cfg.get("llm_model", ""),
        "pdf_vlm_enabled": bool(cfg.get("pdf_vlm_enabled", False)),
        "vlm_url": cfg.get("vlm_url", ""),
        "vlm_model": cfg.get("vlm_model", ""),
        "caption_language": cfg.get("caption_language", ""),
        "redact_pii_enabled": bool(cfg.get("redact_pii_enabled", False)),
        "auto_keywords_n": _clamp_aux(cfg.get("auto_keywords_n", 0)),
        "auto_questions_n": _clamp_aux(cfg.get("auto_questions_n", 0)),
        "expand_to_parent_enabled": bool(cfg.get("expand_to_parent_enabled", False)),
        "parent_max_chars": max(0, min(int(cfg.get("parent_max_chars") or 12000), 20000)),
        "chunk_max_chars": max(
            1000, min(int(cfg.get("chunk_max_chars", DEFAULT_CHUNK_MAX_CHARS)), 20000)
        ),
        "chunk_overlap_chars": max(0, min(int(cfg.get("chunk_overlap_chars", 200)), 999)),
        "context_window": max(0, min(int(cfg.get("context_window", 1)), 10)),
        "embedding_tokenizer": str(cfg.get("embedding_tokenizer") or ""),
        "embedding_max_tokens": max(0, min(int(cfg.get("embedding_max_tokens") or 0), 1000000)),
        "video_frames_enabled": bool(cfg.get("video_frames_enabled", False)),
        "video_frames_interval_sec": int(cfg.get("video_frames_interval_sec") or 8),
        "video_frames_max": int(cfg.get("video_frames_max") or 300),
        **{f"{lane}_mode": _lane_mode(cfg, lane) for lane in _LANE_NAMES},
        # Read-only: which lanes run with this config and what each waits for.
        "lanes": _lane_status(cfg),
    }


def _resolve_rag(rag_id, getter):
    """Fetch the VectorRAG for one knowledge base, 404-ing on an unknown id.

    An unregistered id is a caller mistake (bad URL / stale UI), not a backend
    outage, so it must not surface as the 503 an unreachable Qdrant produces.
    """
    from src.rag_registry import RagNotFound

    try:
        return getter(rag_id)
    except RagNotFound:
        raise HTTPException(404, f"Unknown knowledge base '{rag_id}'")


def _reset_rag():
    import src.rag_singleton as _rs

    # Clear every knowledge base, not just the default one — an embedding or
    # Qdrant config change invalidates all of them equally.
    _rs.reset()
    # Earlier failures say nothing about the endpoint the new settings point at.
    from src.rag_vector import clear_rerank_failures

    clear_rerank_failures()
    try:
        from src.embeddings import reset_http_embed_state

        reset_http_embed_state()
    except Exception:
        pass


def setup_rag_routes():
    router = APIRouter(prefix="/api/rag", tags=["rag"], dependencies=[Depends(require_admin)])
    # Ingest runs in the separate rag-ingest-worker container (RQ). No in-process
    # worker to start here — the app only enqueues and reads job status.

    @router.get("/bases")
    def list_bases():
        """The registered knowledge bases (name, description, language, counts).

        The same catalogue the outward REST service serves at ``/v1/rags``
        (src/rag_api.py) — exposed here too so the Talos UI can manage the bases
        without going through the other port.
        """
        from src import rag_mini
        from src.rag_registry import describe
        from src.rag_registry import list_bases as _list

        connections = rag_mini.sync()
        return {
            "bases": [rag_mini.annotate(describe(e), connections) for e in _list(include_mini=True)]
        }

    @router.post("/bases")
    def create_base(body: RagBaseCreate):
        """Register a knowledge base. Its Qdrant collection is created on first
        use, sized by the embedding model live at that moment."""
        from src.rag_registry import RagConflict, describe
        from src.rag_registry import create_base as _create

        try:
            entry = _create(
                name=body.name,
                description=body.description,
                language=body.language,
                rag_id=body.id or None,
            )
        except RagConflict as e:
            raise HTTPException(409, f"A knowledge base with id '{e.args[0]}' already exists")
        except ValueError as e:
            raise HTTPException(400, str(e))
        return describe(entry)

    @router.patch("/bases/{base_id}")
    def update_base(base_id: str, body: RagBaseUpdate):
        """Edit a base's name, description or language. Id and collection are
        immutable — external callers address bases by id."""
        from src.rag_registry import RagNotFound, describe, get_base, is_mini
        from src.rag_registry import update_base as _update

        try:
            # A mini RAG is named after its database and only the SQL feature
            # reads it, so these three have no meaning there.
            mini = is_mini(get_base(base_id))
            entry = _update(
                base_id,
                name=None if mini else body.name,
                description=body.description,
                language=body.language,
                chat_enabled=None if mini else body.chat_enabled,
                access=None if mini else body.access,
            )
            if body.connection_id is not None:
                from src import rag_mini

                rag_mini.rebind(base_id, body.connection_id)
                entry = get_base(base_id)
        except RagNotFound:
            raise HTTPException(404, f"Unknown knowledge base '{base_id}'")
        except ValueError as e:
            raise HTTPException(400, str(e))
        return describe(entry)

    @router.delete("/bases/{base_id}")
    def delete_base(base_id: str, drop_data: bool = True):
        """Unregister a base and, unless ``drop_data=false``, drop its vectors.

        The default base cannot be deleted — every un-targeted caller, including
        Talos chat, resolves to it.
        """
        from src import rag_mini
        from src.rag_registry import RagNotFound, get_base, is_mini
        from src.rag_registry import delete_base as _delete

        try:
            if is_mini(get_base(base_id)) and not rag_mini.is_orphaned(base_id):
                raise HTTPException(
                    400, "This mini RAG belongs to a database. Remove it in Integrations first."
                )
            entry = _delete(base_id, drop_collection=drop_data)
        except RagNotFound:
            raise HTTPException(404, f"Unknown knowledge base '{base_id}'")
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {"deleted": entry.get("id"), "dropped_data": bool(drop_data)}

    @router.get("/bases/{base_id}/config")
    def get_base_config(base_id: str):
        """One base's effective pipeline settings, plus what it overrides.

        ``config`` is what the base actually runs with, ``inherited`` the global
        defaults behind it, and ``overridden`` the keys this base sets itself —
        enough for the UI to mark each field as inherited or changed without a
        second request.
        """
        from src.rag_config import GLOBAL_KEYS, effective_config, global_config, overrides_for
        from src.rag_registry import RagNotFound, get_base

        try:
            get_base(base_id)
        except RagNotFound:
            raise HTTPException(404, f"Unknown knowledge base '{base_id}'")
        return {
            "rag_id": base_id,
            "config": _public(effective_config(base_id)),
            "inherited": _public(global_config()),
            "overridden": sorted(overrides_for(base_id).keys()),
            # Infrastructure the base cannot change; the UI renders these
            # read-only with a pointer to the global page.
            "global_keys": sorted(GLOBAL_KEYS),
        }

    @router.put("/bases/{base_id}/config")
    def set_base_config(base_id: str, body: RagBaseConfigUpdate):
        """Replace one base's overrides.

        The client submits the full config it is showing plus ``inherit`` — the
        keys it wants handed back to the global defaults. Anything that merely
        equals the global value is stored as inherited rather than as an
        override, so a later change to the global default still propagates.
        """
        from src.rag_config import (
            effective_config,
            global_config,
            overrides_for,
            set_overrides,
        )
        from src.rag_registry import RagNotFound, get_base

        try:
            get_base(base_id)
        except RagNotFound:
            raise HTTPException(404, f"Unknown knowledge base '{base_id}'")

        # Secrets are never echoed, so an empty field means "unchanged" — take
        # the base's current effective value rather than wiping the key.
        normalized = _normalize(body.config, effective_config(base_id))
        inherit = set(body.inherit or ())
        patch = {k: v for k, v in normalized.items() if k not in inherit}
        set_overrides(base_id, patch)
        _reset_rag()
        return {
            "rag_id": base_id,
            "config": _public(effective_config(base_id)),
            "inherited": _public(global_config()),
            "overridden": sorted(overrides_for(base_id).keys()),
        }

    @router.get("/config")
    def get_config():
        settings = load_settings()
        cfg = (
            settings.get("rag_pipeline", {})
            if isinstance(settings.get("rag_pipeline"), dict)
            else {}
        )
        return _public(cfg)

    @router.put("/config")
    def set_config(body: RagPipelineConfig):
        settings = load_settings()
        current = (
            settings.get("rag_pipeline", {})
            if isinstance(settings.get("rag_pipeline"), dict)
            else {}
        )
        cfg = _normalize(body, current)
        if not cfg["enabled"]:
            settings["rag_pipeline"] = cfg
            save_settings(settings)
            _reset_rag()
            return _public(cfg)
        if cfg["provider"] == "external":
            if not cfg["external_url"]:
                raise HTTPException(400, "External retrieval URL is required")
            if not cfg["external_dataset_id"]:
                raise HTTPException(400, "External dataset/knowledge-base id is required")
        else:
            if not cfg["embedding_url"]:
                raise HTTPException(400, "Embedding URL is required")
            if not cfg["embedding_model"]:
                raise HTTPException(400, "Embedding model is required")
            if not cfg["qdrant_url"]:
                raise HTTPException(400, "Qdrant URL is required")
        settings["rag_pipeline"] = cfg
        save_settings(settings)
        _reset_rag()
        return _public(cfg)

    @router.post("/test")
    def test_config():
        settings = load_settings()
        cfg = (
            settings.get("rag_pipeline", {})
            if isinstance(settings.get("rag_pipeline"), dict)
            else {}
        )
        if str(cfg.get("provider") or "internal").strip().lower() == "external":
            from src.rag_external import ExternalRagClient

            client = ExternalRagClient(cfg)
            if not client.configured:
                raise HTTPException(400, "External retrieval URL and dataset id are required.")
            try:
                results = client.search("test", k=1)
            except Exception as e:
                raise HTTPException(503, f"External RAG service is not reachable: {e}")
            return {"ok": True, "provider": "external", "sample_count": len(results)}

        _reset_rag()
        from src.rag_singleton import get_rag_manager

        rag = get_rag_manager()
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(
                503, "RAG is not available. Check embedding, Qdrant, and dependencies."
            )
        stats = rag.get_stats()
        reranker = (
            rag.test_reranker()
            if hasattr(rag, "test_reranker")
            else {"configured": False, "ok": False}
        )
        return {"ok": True, "stats": stats, "reranker": reranker}

    @router.post("/test-endpoint")
    def test_endpoint(body: RagEndpointTest):
        """Probe a single configured endpoint with the (possibly unsaved)
        values from the settings form. Each kind gets a minimal real request;
        failures surface as HTTP errors so the UI shows the actual cause."""
        import httpx

        kind = (body.kind or "").strip().lower()
        url = (body.url or "").strip()
        if not url:
            raise HTTPException(400, "URL is required")
        settings = load_settings()
        cfg = (
            settings.get("rag_pipeline", {})
            if isinstance(settings.get("rag_pipeline"), dict)
            else {}
        )
        key_field = {
            "external": "external_api_key",
            "qdrant": "qdrant_api_key",
            "rerank": "rerank_api_key",
        }.get(kind)
        api_key = (body.api_key or "").strip() or (
            str(cfg.get(key_field) or "") if key_field else ""
        )
        model = (body.model or "").strip()
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        try:
            if kind == "external":
                from src.rag_external import ExternalRagClient

                client = ExternalRagClient(
                    {
                        "external_url": url,
                        "external_api_key": api_key,
                        "external_dataset_id": (body.dataset_id or "").strip()
                        or str(cfg.get("external_dataset_id") or ""),
                    }
                )
                if not client.configured:
                    raise HTTPException(400, "External retrieval URL and dataset id are required")
                results = client.search("ping", k=1)
                return {"ok": True, "detail": f"{len(results)} result(s)"}
            if kind == "qdrant":
                r = httpx.get(
                    url.rstrip("/") + "/collections",
                    headers={"api-key": api_key} if api_key else {},
                    timeout=10,
                )
                r.raise_for_status()
                n = len((r.json().get("result") or {}).get("collections") or [])
                return {"ok": True, "detail": f"{n} collection(s)"}
            if kind in ("embedding", "image_embed"):
                r = httpx.post(
                    url, json={"model": model, "input": ["ping"]}, headers=headers, timeout=20
                )
                r.raise_for_status()
                data = r.json().get("data") or []
                dim = len((data[0] or {}).get("embedding") or []) if data else 0
                return {"ok": True, "detail": f"dim {dim}"}
            if kind == "rerank":
                r = httpx.post(
                    url,
                    json={"model": model, "query": "ping", "documents": ["ping"]},
                    headers=headers,
                    timeout=20,
                )
                r.raise_for_status()
                return {"ok": True}
            if kind in ("llm", "vlm"):
                from src.rag_vector import _openai_chat_url

                r = httpx.post(
                    _openai_chat_url(url),
                    json={
                        "model": model,
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 1,
                    },
                    headers=headers,
                    timeout=30,
                )
                r.raise_for_status()
                return {"ok": True}
            if kind == "asr":
                # No sample audio to send — probe the route instead. A 4xx
                # validation error still proves the endpoint exists; only a
                # missing route or a transport/server error fails.
                r = httpx.post(url, headers=headers, timeout=10)
                if r.status_code == 404 or r.status_code >= 500:
                    raise HTTPException(503, f"ASR endpoint returned HTTP {r.status_code}")
                from src.speech_model import speech_model

                used = speech_model(url, model)
                return {"ok": True, "detail": used or f"HTTP {r.status_code}"}
            raise HTTPException(400, f"Unknown endpoint kind: {kind}")
        except HTTPException:
            raise
        except httpx.HTTPStatusError as e:
            detail = (e.response.text or "")[:300]
            raise HTTPException(503, f"HTTP {e.response.status_code}: {detail}")
        except Exception as e:
            raise HTTPException(503, str(e) or e.__class__.__name__)

    @router.post("/rebuild")
    def rebuild_index(rag_id: str | None = None):
        """Recreate the Qdrant collection (drops all vectors) AND delete the
        stored RAG uploads so no orphaned big files (videos/PDFs) linger.

        Needed after an embedding-model change alters the vector dimension — the
        `/rag` workspace exposes this as a "Rebuild index" button so the admin
        never has to touch Qdrant directly. The text + visual collections are
        recreated and every managed upload file is removed (external indexed
        directories are left untouched); re-upload to re-ingest.

        ``rag_id`` picks the knowledge base to rebuild; omitted means the
        default one.
        """
        _reset_rag()
        from src.rag_singleton import get_rag_manager, last_init_error

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not hasattr(rag, "rebuild_index"):
            from pathlib import Path

            import src.rag_singleton as _rs
            from src.rag_registry import collection_for
            from src.rag_vector import VectorRAG

            base_dir = Path(__file__).parent.parent
            rag = VectorRAG(
                persist_directory=str(base_dir / "data" / "rag"),
                recreate_index=True,
                collection_name=collection_for(rag_id),
            )
            if not getattr(rag, "healthy", False):
                detail = rag.last_error or last_init_error()
                raise HTTPException(
                    503,
                    f"RAG rebuild failed: {detail or 'check embedding, Qdrant, and dependencies.'}",
                )
            _rs.set_instance(rag_id, rag)
            _rs._last_error = ""
        else:
            ok = rag.rebuild_index()
            if not ok:
                raise HTTPException(
                    503, f"Rebuild failed: {getattr(rag, 'last_error', 'unknown error')}"
                )
        # Purge the stored uploads so the rebuild is a true clean slate (no big
        # orphaned media/docs). External indexed directories are left intact.
        purged = {"removed": 0, "freed_bytes": 0}
        try:
            from routes.personal_routes import purge_managed_uploads

            purged = purge_managed_uploads(rag_id)
        except Exception as e:
            import logging

            logging.getLogger(__name__).warning("upload purge failed: %s", e)
        # Cached parses reference the figure/keyframe assets the purge just
        # removed, so they must go too.
        try:
            parse_cache = rag._parse_cache()
            if parse_cache is not None:
                parse_cache.clear()
        except Exception as e:
            import logging

            logging.getLogger(__name__).warning("parse cache purge failed: %s", e)
        freed_mb = round(purged.get("freed_bytes", 0) / (1024 * 1024), 1)
        from src.rag_registry import invalidate_counts

        invalidate_counts()
        return {
            "ok": True,
            "removed_files": purged.get("removed", 0),
            "freed_mb": freed_mb,
            "message": (
                f"Index recreated. Removed {purged.get('removed', 0)} uploaded file(s) "
                f"({freed_mb} MB freed). Re-upload to re-ingest."
            ),
        }

    @router.post("/bases/{base_id}/reindex")
    def reindex_base(base_id: str, reparse: bool = False):
        """Re-index every document of a base with its current settings (worker job).

        A document whose stored file is gone can't be re-indexed; it stays as it
        is and is reported as skipped.
        """
        from src import rag_worker
        from src.rag_scopes import SCOPE_IDS
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(base_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        specs = []
        skipped = []
        for doc in rag.list_documents(exclude_scopes=SCOPE_IDS):
            try:
                specs.append(rag.requeue_spec(doc.get("doc_id") or "", reparse=reparse))
            except LookupError:
                skipped.append(doc.get("filename") or doc.get("source"))
        if not specs:
            return {"ok": True, "queued": 0, "skipped": skipped, "job_id": None}
        try:
            job = rag_worker.start_index_files(specs, owner=None, base_id=base_id)
        except Exception:
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {
            "ok": True,
            "queued": len(specs),
            "skipped": skipped,
            "job_id": job.get("id"),
            "status": job.get("status"),
        }

    @router.post("/bases/{base_id}/adopt-legacy-sql")
    def adopt_legacy_sql(base_id: str):
        """Move the schema files still in the default base into this mini RAG.

        They were uploaded before there was one mini RAG per database, so only an
        administrator can say which database they describe. Until this has run
        they stay in the default base and keep being retrieved.
        """
        from routes.personal_routes import base_upload_dir
        from src import rag_mini, rag_worker
        from src.rag_registry import RagNotFound, get_base, is_mini
        from src.rag_singleton import get_rag_manager

        try:
            entry = get_base(base_id)
        except RagNotFound:
            raise HTTPException(404, f"Unknown knowledge base '{base_id}'")
        if not is_mini(entry) or rag_mini.is_orphaned(base_id):
            raise HTTPException(400, "Only a mini RAG with a database can take over these files")
        legacy = _resolve_rag(None, get_rag_manager)
        if not legacy or not getattr(legacy, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        files, moves, skipped = rag_mini.plan_adoption(legacy, base_upload_dir(base_id))
        if not files:
            return {"ok": True, "queued": 0, "skipped": skipped, "job_id": None}
        try:
            job = rag_worker.start_adopt_legacy_sql(files, moves, base_id)
        except Exception:
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {
            "ok": True,
            "queued": len(files),
            "skipped": skipped,
            "job_id": job.get("id"),
            "status": job.get("status"),
        }

    @router.get("/git-sync")
    def git_sync_status():
        """The configured Git repositories, each with its last run and any job under
        way. Reads the saved settings, so a repository appears here once saved."""
        from src import rag_git_sync

        return {"repos": rag_git_sync.status()}

    class GitFolderProbe(BaseModel):
        url: str
        branch: str = ""
        token: str = ""

    # Registered before the route below, which would take "folders" for a repository id.
    @router.post("/git-sync/folders")
    def git_sync_folders(body: GitFolderProbe):
        """The folders of a repository, saved or not, for the mapping to choose from.

        An empty token falls back to the saved one of that repository.
        """
        from src import rag_git_sync

        try:
            [repo] = rag_git_sync.normalize_repos(
                [{"url": body.url, "branch": body.branch, "token": body.token}]
            )
        except ValueError as e:
            raise HTTPException(400, str(e))
        token = repo["token"] or rag_git_sync._token_for(repo["id"])
        try:
            folders = rag_git_sync.list_folders(repo["url"], repo["branch"], token)
        except rag_git_sync.GitSyncError as e:
            raise HTTPException(400, str(e))
        return {"folders": folders}

    @router.post("/git-sync/{repo_id}")
    def git_sync_start(repo_id: str):
        """Sync one configured repository now, what ``update_rag`` does from outside."""
        from src import rag_git_sync

        try:
            job = rag_git_sync.start(repo_id)
        except rag_git_sync.GitSyncError as e:
            raise HTTPException(400, str(e))
        return {
            "ok": True,
            "job_id": job.get("id"),
            "status": job.get("status"),
            "already_queued": bool(job.get("already_queued")),
        }

    @router.get("/search")
    def test_search(q: str, k: int | None = None, rag_id: str | None = None):
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(
                503, "RAG is not available. Check embedding, Qdrant, and dependencies."
            )
        from src.rag_config import effective_config

        # Tuning comes from the base being searched, not the global block —
        # a base may set its own top-k.
        cfg = effective_config(rag_id)
        final_k = _clamp_k(k if k is not None else cfg.get("search_top_k", 5))
        candidate_k = max(
            final_k, _clamp_candidate_k(cfg.get("candidate_top_k", DEFAULT_CANDIDATE_TOP_K))
        )
        # Keep old schema files out, exactly as the chat pipeline does — otherwise
        # this test box returns chunks a real answer would never be built from.
        from src.rag_scopes import SCOPE_IDS

        results = rag.search(
            q,
            k=final_k,
            owner=None,
            candidate_k=candidate_k,
            exclude_scopes=SCOPE_IDS,
        )
        return {
            "ok": True,
            "count": len(results),
            "rerank_error": next((r["rerank_error"] for r in results if r.get("rerank_error")), ""),
            "results": [
                {
                    "filename": (r.get("metadata") or {}).get("filename")
                    or (r.get("metadata") or {}).get("source")
                    or "unknown",
                    "modality": (r.get("metadata") or {}).get("modality") or "text",
                    "image_url": (r.get("metadata") or {}).get("image_url"),
                    "similarity": r.get("similarity"),
                    "rerank_score": r.get("rerank_score"),
                    "snippet": (r.get("document") or "")[:500],
                }
                for r in results
            ],
        }

    @router.get("/gate-verdicts")
    def gate_verdicts():
        """The sufficiency and grounding checks' latest verdicts, newest last."""
        return {"verdicts": recent_verdicts()}

    @router.get("/rerank-health")
    def rerank_health():
        from src.rag_vector import rerank_failure_summary

        return rerank_failure_summary()

    @router.get("/jobs")
    def list_rag_jobs():
        from src import rag_worker

        return {"jobs": rag_worker.list_jobs()}

    @router.get("/jobs/diagnostics")
    def rag_jobs_diagnostics():
        from src import rag_worker

        return rag_worker.diagnostics()

    @router.get("/jobs/{job_id}")
    def get_rag_job(job_id: str):
        from src import rag_worker

        job = rag_worker.get_job(job_id)
        if not job:
            raise HTTPException(404, "RAG job not found")
        return job

    @router.post("/jobs/clear")
    def clear_rag_jobs():
        from src import rag_worker

        return {"removed": rag_worker.clear_jobs()}

    @router.post("/jobs/{job_id}/cancel")
    def cancel_rag_job(job_id: str):
        from src import rag_worker

        job = rag_worker.cancel_job(job_id)
        if not job:
            raise HTTPException(404, "RAG job not found")
        return job

    @router.delete("/jobs/{job_id}")
    def delete_rag_job(job_id: str):
        from src import rag_worker

        return {"deleted": rag_worker.delete_job(job_id)}

    @router.get("/documents")
    def list_documents(rag_id: str | None = None):
        """The base's documents.

        Schema files that have not moved to a mini RAG yet are left out: they are
        not part of what this base answers from.
        """
        from src.rag_scopes import SCOPE_IDS
        from src.rag_singleton import get_rag_manager, last_init_error

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            # Don't 503 — the UI shows a friendly state with the real reason.
            return {"available": False, "documents": [], "error": last_init_error()}
        try:
            sparse = rag.sparse_status()
        except Exception:
            sparse = None
        return {
            "available": True,
            "documents": rag.list_documents(exclude_scopes=SCOPE_IDS),
            "sparse": sparse,
        }

    @router.get("/documents/chunks")
    def list_document_chunks(source: str, rag_id: str | None = None):
        """Every indexed chunk for one source file (explorer/debug view)."""
        from src.rag_singleton import get_rag_manager, last_init_error

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            return {"available": False, "chunks": [], "error": last_init_error()}
        return {"available": True, "source": source, "chunks": rag.get_document_chunks(source)}

    @router.get("/documents/detail")
    def document_detail(
        doc_id: str | None = None, source: str | None = None, rag_id: str | None = None
    ):
        """Register view of one document: id, hash, versions, duplicates, warnings."""
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        if not doc_id and not source:
            raise HTTPException(400, "Pass doc_id or source")
        detail = rag.document_detail(doc_id=doc_id, source=source)
        if not detail:
            raise HTTPException(404, "Document is not in the register")
        return detail

    class DocumentAction(BaseModel):
        doc_id: str
        reparse: bool = False
        version: int | None = None

    def _queue_document(body: DocumentAction, rag_id: str | None, restore: bool):
        from src import rag_worker
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        if restore and body.version is None:
            raise HTTPException(400, "Pass the version to restore")
        try:
            spec = rag.requeue_spec(
                body.doc_id,
                reparse=body.reparse,
                version=body.version if restore else None,
            )
        except LookupError as e:
            raise HTTPException(404, str(e))
        try:
            job = rag_worker.start_index_files([spec], owner=None, base_id=rag_id)
        except Exception:
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {"ok": True, "job_id": job.get("id"), "status": job.get("status")}

    @router.post("/documents/reindex")
    def reindex_document(body: DocumentAction, rag_id: str | None = None):
        """Re-index one document now; ``reparse`` also bypasses the parse cache."""
        return _queue_document(body, rag_id, restore=False)

    @router.post("/documents/restore")
    def restore_document_version(body: DocumentAction, rag_id: str | None = None):
        """Make a retained older version current again (indexed as a new version)."""
        return _queue_document(body, rag_id, restore=True)

    @router.post("/documents/replace")
    async def replace_document(
        doc_id: str = Form(...),
        file: UploadFile = File(...),
        rag_id: str | None = None,
    ):
        """Replace an uploaded document with another file.

        The new file is indexed first and the old document is deleted only once
        that succeeded (worker job), so a broken replacement never leaves a gap.
        Documents from an indexed directory are replaced in the directory
        itself — the next sync would otherwise bring the old file back.
        """
        from routes.personal_routes import _personal_upload_dir_for_owner, store_upload
        from src import rag_documents as rd
        from src import rag_worker
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        register = rag._register()
        row = register.get(rag.collection_name, doc_id) if register else None
        if not row or row["status"] == rd.DELETED:
            raise HTTPException(404, "Document is not in the register")
        if row["origin"] == rd.ORIGIN_DIRECTORY:
            raise HTTPException(
                400,
                "This document comes from an indexed directory — replace the file there; "
                "the next directory sync picks it up.",
            )
        if row["origin"] == rd.ORIGIN_GIT:
            raise HTTPException(
                400,
                "This document comes from a Git repository — change the file there; "
                "the next update picks it up.",
            )
        if rd.is_within(row["source"], rd.managed_uploads_dir()):
            upload_dir = os.path.dirname(row["source"])
        else:
            upload_dir = _personal_upload_dir_for_owner(
                "kb-" + rag_id if rag_id and rag_id != "default" else "global"
            )
        file_path, stored_name, safe_name = await store_upload(file, upload_dir)
        meta = {
            "source": file_path,
            "filename": safe_name,
            "stored_filename": stored_name,
            "directory": upload_dir,
            "type": os.path.splitext(safe_name)[1].lower(),
            **rd.upload_identity(file.filename),
            "_replaces": doc_id,
        }
        for key in ("owner", "scope"):
            if row.get(key):
                meta[key] = row[key]
        if "redact_pii" in (row.get("ingest_meta") or {}):
            meta["redact_pii"] = row["ingest_meta"]["redact_pii"]
        try:
            job = rag_worker.start_index_files([(file_path, meta)], owner=None, base_id=rag_id)
        except Exception:
            rd.delete_managed_file(file_path)
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {"ok": True, "job_id": job.get("id"), "status": job.get("status")}

    @router.post("/sparse/rebuild")
    def rebuild_sparse_vectors(rag_id: str | None = None):
        """Re-encode the keyword (BM25) vectors in the base's language (worker job)."""
        from src import rag_worker

        try:
            job = rag_worker.start_rebuild_sparse(rag_id)
        except Exception:
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {"ok": True, "job_id": job.get("id"), "status": job.get("status")}

    @router.post("/register/sync")
    def sync_document_register(rag_id: str | None = None):
        """Adopt documents indexed before the register existed (worker job)."""
        from src import rag_worker

        try:
            job = rag_worker.start_sync_register(rag_id)
        except Exception:
            raise HTTPException(503, "Ingest queue unavailable — is Redis running?")
        return {"ok": True, "job_id": job.get("id"), "status": job.get("status")}

    @router.get("/documents/search")
    def search_document_chunks(q: str, limit: int = 200, rag_id: str | None = None):
        """Keyword scan across every indexed chunk (explorer search box)."""
        from src.rag_scopes import SCOPE_IDS
        from src.rag_singleton import get_rag_manager, last_init_error

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            return {"available": False, "hits": [], "error": last_init_error()}
        # Same exclusion as the document list.
        hits = rag.grep_chunks(
            q, limit=max(1, min(int(limit or 200), 1000)), exclude_scopes=SCOPE_IDS
        )
        return {"available": True, "query": q, "count": len(hits), "hits": hits}

    @router.get("/documents/original")
    def download_original_document(source: str, rag_id: str | None = None):
        """Download the file exactly as it was ingested (not the text dump).

        Only files that are actually indexed can be fetched: the source string
        is checked against the index before it ever reaches the filesystem, so
        the query parameter can't be used to read arbitrary paths.
        """
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        return original_file_response(source, rag.list_documents())

    @router.get("/documents/export")
    def export_document(source: str, rag_id: str | None = None, annotated: bool = False):
        """Download the indexed text of one source file as Markdown.

        By default the file is the document's own text, reassembled without any
        ingest annotations (see ``clean_document_text``). ``annotated=true``
        returns the ingest-quality audit dump instead: exactly the text the retriever sees,
        grouped by page (page text followed by its figures) when page provenance
        is available, including embedded-but-hidden enrichment (context blurbs,
        aux terms), so two ingests of the same document can be diffed.
        """
        from fastapi.responses import PlainTextResponse

        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        chunks = rag.get_document_chunks(source)
        if not chunks:
            raise HTTPException(404, "No indexed chunks for this source")

        base = os.path.basename(source) or "document"
        if not annotated:
            fname = f"{os.path.splitext(base)[0] or 'document'}.md"
            return PlainTextResponse(
                clean_document_text(chunks),
                media_type="text/markdown; charset=utf-8",
                headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(fname)}"},
            )
        lines = [
            f"# Ingest dump: {base}",
            "",
            f"- source: `{source}`",
            f"- chunks: {len(chunks)}",
            f"- context summaries: {sum(bool(c.get('context')) for c in chunks)}/{len(chunks)} chunks",
            f"- keyword/question enrichment: {sum(bool(c.get('aux_terms')) for c in chunks)}/{len(chunks)} chunks",
            f"- context errors: {sum(bool(c.get('context_error')) for c in chunks)}",
            f"- keyword/question errors: {sum(bool(c.get('aux_terms_error')) for c in chunks)}",
            f"- exported: {datetime.now().isoformat(timespec='seconds')}",
            "",
        ]
        for c in chunks:
            meta = c.get("metadata") or {}
            prov = [f"chunk #{c.get('seq', 0)}"]
            if c.get("modality"):
                prov.append(str(c["modality"]))
            if meta.get("page"):
                prov.append(f"page {meta['page']}")
            prov.append(f"{len(c.get('content') or '')} chars")
            lines.append(f"## {' · '.join(prov)}")
            lines.append("")
            if c.get("context"):
                lines.append(f"> context: {c['context']}")
            if c.get("aux_terms"):
                lines.append(f"> keywords/questions: {c['aux_terms']}")
            if c.get("context_error"):
                lines.append(f"> context_error: {c['context_error']}")
            if c.get("aux_terms_error"):
                lines.append(f"> aux_terms_error: {c['aux_terms_error']}")
            if any(
                c.get(key) for key in ("context", "aux_terms", "context_error", "aux_terms_error")
            ):
                lines.append("")
            lines.append(c.get("content") or "")
            lines.append("")
        # RFC 5987 filename* so non-ASCII upload names survive the header.
        fname = f"{base}.ingested.md"
        headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(fname)}"}
        return PlainTextResponse(
            "\n".join(lines), media_type="text/markdown; charset=utf-8", headers=headers
        )

    class ChunkUpdate(BaseModel):
        source: str
        content: str

    @router.put("/documents/chunks/{chunk_id}")
    def update_document_chunk(chunk_id: str, body: ChunkUpdate, rag_id: str | None = None):
        """Edit one chunk's text and re-embed it in place (same id + meta)."""
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        if not body.content.strip():
            raise HTTPException(400, "Chunk content cannot be empty")
        ok = rag.update_chunk(body.source, chunk_id, body.content)
        if not ok:
            raise HTTPException(404, "Chunk not found or could not be re-embedded")
        return {"ok": True, "id": chunk_id}

    @router.delete("/documents/chunks/{chunk_id}")
    def delete_document_chunk(chunk_id: str, source: str, rag_id: str | None = None):
        """Delete a single indexed chunk (explorer debug action)."""
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        ok = rag.delete_chunk(source, chunk_id)
        if not ok:
            raise HTTPException(404, "Chunk not found")
        from src.rag_registry import invalidate_counts

        invalidate_counts()
        return {"ok": True, "id": chunk_id}

    @router.delete("/documents")
    def delete_document(source: str, rag_id: str | None = None):
        from src.rag_singleton import get_rag_manager

        rag = _resolve_rag(rag_id, get_rag_manager)
        if not rag or not getattr(rag, "healthy", False):
            raise HTTPException(503, "RAG is not available")
        removed = rag.delete_by_source(source)
        from src.rag_registry import invalidate_counts

        invalidate_counts()
        # Also drop the stored upload file so deleting a document actually frees
        # disk (big videos/PDFs). Only managed uploads — never external dirs.
        file_deleted = False
        try:
            from routes.personal_routes import delete_managed_upload

            file_deleted = delete_managed_upload(source)
        except Exception as e:
            import logging

            logging.getLogger(__name__).warning("upload file cleanup failed: %s", e)
        return {
            "deleted": removed > 0,
            "removed_count": removed,
            "file_deleted": file_deleted,
            "source": source,
        }

    return router
