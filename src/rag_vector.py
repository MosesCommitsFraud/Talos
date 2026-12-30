"""
rag_vector.py

Haystack-orchestrated RAG over Qdrant with native hybrid retrieval and a
vLLM cross-encoder reranker.

Pipeline:
  * Parsing + chunking : Docling structure + native text readers, followed by
    one section-aware chunker for every lane (``rag_structure.split_documents``).
  * Dense embeddings   : vLLM (OpenAI-compatible) via Haystack ``OpenAI*Embedder``.
  * Sparse embeddings  : FastEmbed BM25/IDF via Haystack ``Fastembed*SparseEmbedder``.
  * Vector store       : Qdrant with named dense+sparse vectors; server-side RRF
    fusion through ``QdrantHybridRetriever``.
  * Reranking          : vLLM reranker (``/v1/rerank``) as the 2nd stage.

Config comes from the saved ``rag_pipeline`` settings (UI fields) and is bridged
to env vars (see ``_apply_saved_rag_config``). Qdrant is **required** — there is
no ChromaDB / SQLite-FTS fallback any more. The public ``VectorRAG`` API
(``search``, ``index_personal_documents``, ``remove_directory``,
``delete_by_source``, ``rebuild_index``, ``get_stats``, ``add_document``,
``add_documents_batch``, ``retrieve``, ``test_reranker``, ``healthy``) is
unchanged, so existing callers — ``rag_singleton``, ``chat_processor``,
``ai_interaction``, the personal/diagnostics routes and ``rag_worker`` — keep
working. All Haystack imports are lazy so the MIT core stays importable without
the optional RAG dependencies installed.
"""

import contextvars
import hashlib
import logging
import os
import re
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

logger = logging.getLogger(__name__)

DEFAULT_FILE_EXTENSIONS: Set[str] = {
    # Plain text / code (read directly, length-split)
    ".txt",
    ".md",
    ".py",
    ".json",
    ".yaml",
    ".yml",
    ".css",
    ".js",
    ".ts",
    # Rich documents (Docling or native OpenDocument parse + chunking)
    ".csv",
    ".html",
    ".xhtml",
    ".adoc",
    ".pdf",
    ".docx",
    ".pptx",
    ".xlsx",
    ".odt",
    ".odp",
    ".ods",
    ".xls",
    ".epub",
    # Legacy (LibreOffice-converted) and macro Office formats
    ".doc",
    ".ppt",
    ".rtf",
    ".docm",
    ".pptm",
    ".xlsm",
    # Containers: every member/attachment becomes a document of its own
    ".zip",
    ".eml",
    ".msg",
    # Subtitles: timed transcript segments without ASR
    ".srt",
    ".vtt",
    # Images (Docling OCR + layout)
    ".png",
    ".jpg",
    ".jpeg",
    ".tif",
    ".tiff",
    ".bmp",
    ".webp",
    ".gif",
    # Audio/video (only indexed when the ASR lane is enabled; otherwise each is
    # reported as a skipped file — see ``_lane_av``).
    ".mp4",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
    ".m4v",
    ".mp3",
    ".wav",
    ".m4a",
    ".flac",
    ".aac",
    ".ogg",
}

# Default text collection — the knowledge base every un-targeted caller gets.
# Other knowledge bases (src/rag_registry.py) each get their own collection and
# pass it to VectorRAG as ``collection_name``.
COLLECTION_NAME = "talos_rag"
# Separate collection for true pixel embeddings (Phase 5). Kept apart from the
# text collection because VL image vectors live in a different space/dimension.
# Per-instance name is ``<text collection>_visual``; this constant is the
# default base's, kept for callers that reference it by name.
VISUAL_COLLECTION_NAME = "talos_rag_visual"
_DEFAULT_SPARSE_MODEL = "Qdrant/bm25"

# Image extensions eligible for the opt-in pixel-embedding lane (see
# ``_image_active``). These already go through Docling OCR for the text spur;
# pixel embedding is *additive* on top of that.
_IMAGE_EXTS: Set[str] = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"}

# Code extension → tree-sitter language name for the opt-in AST code lane (see
# ``_code_active`` / ``_lane_code``). Without the lane these still index fine via
# the plain length splitter.
_CODE_LANGS: Dict[str, str] = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".go": "go",
    ".java": "java",
    ".cs": "csharp",
    ".rs": "rust",
    ".rb": "ruby",
    ".php": "php",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".cc": "cpp",
    ".hpp": "cpp",
}

# tree-sitter node types that represent a "definition" worth being its own chunk,
# unioned across languages (the type strings are language-specific so a single
# set is safe — only the relevant ones ever match for a given grammar).
_DEF_NODE_TYPES: Set[str] = {
    "function_definition",
    "class_definition",
    "function_declaration",
    "generator_function_declaration",
    "class_declaration",
    "method_definition",
    "method_declaration",
    "constructor_declaration",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "type_declaration",
    "struct_declaration",
    "struct_specifier",
    "class_specifier",
    "function_item",
    "struct_item",
    "impl_item",
    "trait_item",
    "enum_item",
    "method",
    "module",
}

_NAME_NODE_TYPES = {
    "identifier",
    "name",
    "type_identifier",
    "field_identifier",
    "property_identifier",
    "constant",
}

_IMPORT_RE = re.compile(
    r"^\s*(?:import\s+.+|from\s+\S+\s+import\s+.+|#include\s+.+|use\s+.+;|using\s+.+;)",
    re.MULTILINE,
)

# Audio/video extensions routed to the opt-in ASR lane (see ``_asr_active``).
# Module-level so the router and the dir-ingest accepted-extension set agree.
_AV_EXTS: Set[str] = {
    ".mp4",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
    ".m4v",
    ".mp3",
    ".wav",
    ".m4a",
    ".flac",
    ".aac",
    ".ogg",
}

# The subset of ``_AV_EXTS`` that actually has a video track — only these are
# eligible for the opt-in keyframe lane (see ``_keyframes_active``).
_VIDEO_EXTS: Set[str] = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"}

# Known plain-text formats: read directly, no content sniffing.
_TEXT_EXTS: Set[str] = {
    ".txt",
    ".md",
    ".markdown",
    ".json",
    ".yaml",
    ".yml",
    ".css",
    ".log",
    ".ini",
    ".cfg",
    ".toml",
    ".sql",
    ".sh",
    ".ps1",
    ".bat",
    ".tex",
    ".rst",
}

# Lanes whose output is worth caching by content hash, with the settings that
# change what they extract. Lanes not listed (plain text, code, xls,
# OpenDocument) are cheap enough to re-run and are never cached.
_LANE_CACHE_ENV: Dict[str, Tuple[str, ...]] = {
    "av": (
        "VIDEO_ASR_ENABLED",
        "VIDEO_ASR_MODEL",
        "VIDEO_ASR_LANGUAGE",
        "VIDEO_ASR_PROMPT",
        "VIDEO_ASR_CHUNK_SEC",
        "VIDEO_ASR_CORRECT_ENABLED",
        "RAG_LLM_MODEL",
        "VIDEO_FRAMES_ENABLED",
        "VIDEO_FRAMES_INTERVAL_SEC",
        "VIDEO_FRAMES_MAX",
        "VIDEO_FRAMES_VLM_MAX_PX",
        "VLM_MODEL",
        "RAG_CAPTION_LANGUAGE",
    ),
    "pdf_vlm": (
        "VLM_MODEL",
        "PDF_VLM_MAX_TOKENS",
        "PDF_VLM_DOC_RATIO",
        "PDF_VLM_PAGE_RATIO",
        "RAG_CAPTION_LANGUAGE",
    ),
    "office_vlm": ("VLM_MODEL", "PDF_VLM_MAX_TOKENS", "RAG_CAPTION_LANGUAGE"),
    "docling": (),
    # LibreOffice conversion, then whichever Office lane the result takes.
    "convert": (
        "PDF_VLM_ENABLED",
        "VLM_URL",
        "VLM_MODEL",
        "PDF_VLM_MAX_TOKENS",
        "RAG_CAPTION_LANGUAGE",
    ),
}


def _asr_active() -> bool:
    """True only when the ASR lane is explicitly enabled *and* an endpoint is set.

    Default deployments leave this off, so audio/video files are rejected with a
    clear message and the embedding/reranker pipeline is completely unchanged —
    "just embedding + reranker like before".
    """
    return bool(os.getenv("VIDEO_ASR_ENABLED", "").strip()) and bool(
        os.getenv("VIDEO_ASR_URL", "").strip()
    )


def _downscale_for_vlm(img):
    """Cap an image's long side before sending it to the vision model.

    Vision-token count scales with pixel count, and the shared vLLM instance
    (chat + VLM on one GPU budget) was OOM-killed by concurrent full-res
    keyframes — the stored asset stays full-res, only the VLM copy shrinks.
    """
    try:
        cap = int(os.getenv("VIDEO_FRAMES_VLM_MAX_PX", "1024") or 1024)
    except Exception:
        cap = 1024
    long_side = max(img.width, img.height)
    if cap <= 0 or long_side <= cap:
        return img
    ratio = cap / long_side
    return img.resize((max(1, int(img.width * ratio)), max(1, int(img.height * ratio))))


def _keyframes_active() -> bool:
    """True when the video keyframe lane is enabled *and* a vision model is set.

    Runs inside the AV lane, so it only ever fires for files that already
    passed the ASR gating. Off by default — adds VLM calls per video."""
    return bool(os.getenv("VIDEO_FRAMES_ENABLED", "").strip()) and bool(
        os.getenv("VLM_URL", "").strip()
    )


def _asr_correct_active() -> bool:
    """True when LLM transcript cleanup is enabled *and* an ingest LLM is set.

    Opt-in: after ASR, the transcript is passed to the LLM to fix recognition
    errors and restore English technical terms (which a German-biased ASR
    mistranscribes). Off by default — adds one LLM call per chunk."""
    return bool(os.getenv("VIDEO_ASR_CORRECT_ENABLED", "").strip()) and bool(
        os.getenv("RAG_LLM_URL", "").strip()
    )


def _asr_language_code(language: str) -> str:
    lang = (language or "").strip().lower()
    return {
        "german": "de",
        "deutsch": "de",
        "de": "de",
        "english": "en",
        "englisch": "en",
        "en": "en",
    }.get(lang, lang)


def _asr_segments(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    segments = []
    for seg in payload.get("segments") or []:
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        segments.append(
            {
                "start": float(seg.get("start") or 0),
                "end": float(seg.get("end") or 0),
                "text": text,
            }
        )
    if not segments and (payload.get("text") or "").strip():
        segments.append({"start": 0.0, "end": 0.0, "text": payload["text"].strip()})
    return segments


def _image_active() -> bool:
    """True only when pixel image embedding is explicitly enabled *and* a VL
    embedding endpoint is configured.

    Off by default: images still get indexed via the Docling OCR/text spur, so
    nothing about the existing pipeline changes. When on, the image's *pixels*
    are additionally embedded into a separate visual collection (Plan B).
    """
    return bool(os.getenv("IMAGE_PIXEL_ENABLED", "").strip()) and bool(
        os.getenv("IMAGE_EMBED_URL", "").strip()
    )


def _code_active() -> bool:
    """True when the AST code lane is enabled. No external endpoint — it needs
    only the optional ``tree-sitter-language-pack``; if that's missing the lane
    degrades to the plain length splitter, so this stays safe to turn on."""
    return bool(os.getenv("CODE_LANE_ENABLED", "").strip())


def _contextual_active() -> bool:
    """True when ingest-time Contextual Retrieval is enabled *and* an ingest LLM
    endpoint is configured. Off by default — a heavier, slower ingest (one LLM
    call per chunk), so it's strictly opt-in."""
    return bool(os.getenv("CONTEXTUAL_RETRIEVAL_ENABLED", "").strip()) and bool(
        os.getenv("RAG_LLM_URL", "").strip()
    )


def _env_int(name: str) -> int:
    try:
        return int(os.getenv(name, "0") or 0)
    except Exception:
        return 0


def _autokw_active() -> bool:
    """True when auto keyword/question generation is on (either count > 0) *and*
    an ingest LLM endpoint is configured. Off by default."""
    if not os.getenv("RAG_LLM_URL", "").strip():
        return False
    return _env_int("RAG_AUTO_KEYWORDS_N") > 0 or _env_int("RAG_AUTO_QUESTIONS_N") > 0


def _expand_active() -> bool:
    """True when small-to-big parent expansion is enabled. No endpoint needed —
    it just re-reads sibling chunks from Qdrant at retrieval time."""
    return bool(os.getenv("EXPAND_TO_PARENT_ENABLED", "").strip())


def _pdf_vlm_active() -> bool:
    """True when VLM transcription is enabled *and* a vision endpoint is
    configured. Off by default — it's a heavier ingest (one VLM call per page or
    embedded image), so strictly opt-in. When on, image-bearing documents
    (slide decks, screenshots, figures) are read by a vision model instead of
    relying on Docling OCR alone."""
    return bool(os.getenv("PDF_VLM_ENABLED", "").strip()) and bool(os.getenv("VLM_URL", "").strip())


def _strip_hidden_pdf_text(path: str, docs):
    """Drop hidden (invisible-on-render) PDF text from extracted chunks.

    The scan runs once per file; matches are removed from every chunk, and a
    chunk left empty afterwards is dropped entirely. On by default, killed by
    ``PDF_HIDDEN_TEXT_FILTER=false``; any failure returns the docs untouched.
    """
    from src.pdf_hidden_text import find_hidden_spans, hidden_filter_active, strip_hidden_text

    if not docs or not hidden_filter_active():
        return docs
    try:
        spans = find_hidden_spans(path)
    except Exception as e:
        logger.warning("hidden-text scan failed for %s: %s", path, e)
        return docs
    if not spans:
        return docs
    kept, removed = [], 0
    from src.rag_structure import clean_content_metadata

    for d in docs:
        text, n = strip_hidden_text(d.content or "", spans)
        removed += n
        if text.strip():
            d.content = text
            clean_content_metadata(d.meta, lambda value: strip_hidden_text(value, spans)[0])
            kept.append(d)
    if removed:
        logger.warning(
            "hidden text: filtered %d span match(es) from %s",
            removed,
            os.path.basename(path),
        )
    return kept


def _redact_docs(docs, override: Optional[bool] = None):
    """Opt-in PII redaction across all extracted chunks.

    ``override`` is the per-document choice made at upload time (the file's
    ``redact_pii`` metadata): ``True``/``False`` win over the global toggle
    (Settings → RAG / ``RAG_REDACT_PII``); ``None`` falls back to it.
    """
    from src.ingest_redaction import redact_pii, redaction_active

    if not docs:
        return docs
    if not (override if override is not None else redaction_active()):
        return docs
    for d in docs:
        if d.content:
            d.content = redact_pii(d.content)
        from src.rag_structure import clean_content_metadata

        clean_content_metadata(d.meta, redact_pii)
    return docs


# Document formats eligible for the VLM lane. PDFs are page-rendered; Office and
# OpenDocument files keep their extracted text and add VLM-captioned images.
_OOXML_DOC_EXTS: Set[str] = {".docx", ".pptx", ".xlsx"}
_OPENDOCUMENT_EXTS: Set[str] = {".odt", ".odp", ".ods"}
_VLM_DOC_EXTS: Set[str] = {".pdf"} | _OOXML_DOC_EXTS | _OPENDOCUMENT_EXTS

# Raster image members inside an Office (OOXML) zip we can hand to the VLM.
# Vector formats (.emf/.wmf) are skipped — the VLM needs raster pixels.
_OOXML_IMG_EXTS: Tuple[str, ...] = (
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".bmp",
    ".tif",
    ".tiff",
    ".webp",
)


def _file_has_images(path: str) -> bool:
    """Best-effort: does this document actually contain images worth a VLM pass?

    Lets the lane auto-select — a text-only PDF/Word stays on the fast Docling
    path; only files with embedded images (slide decks, screenshots, figures)
    pay for vision. PDFs: scan page objects for an image, or a page whose
    vector-graphics signals mark it visually heavy (a chart/diagram drawn as
    path objects has no image XObjects but still needs the vision pass).
    OOXML/OpenDocument: look for raster members under ``*/media/`` or
    ``Pictures/``. On any error, assume True for PDFs (preserve the prior "VLM
    all PDFs" behavior) and False otherwise.
    """
    ext = Path(path).suffix.lower()
    try:
        if ext == ".pdf":
            import pypdfium2 as pdfium
            import pypdfium2.raw as pdfium_c

            from src.pdf_page_triage import (
                is_visually_heavy,
                page_ratio_threshold,
                page_signals,
            )

            pdf = pdfium.PdfDocument(path)
            try:
                thr = page_ratio_threshold()
                for i in range(len(pdf)):
                    sig = page_signals(pdf[i], pdfium_c)
                    if sig["img_count"] or is_visually_heavy(sig, thr):
                        return True
                return False
            finally:
                try:
                    pdf.close()
                except Exception:
                    pass
        if ext in _OOXML_DOC_EXTS | _OPENDOCUMENT_EXTS:
            import zipfile

            with zipfile.ZipFile(path) as z:
                for name in z.namelist():
                    low = name.lower()
                    is_image_member = "/media/" in low or low.startswith("pictures/")
                    if is_image_member and low.endswith(_OOXML_IMG_EXTS):
                        return True
            return False
    except Exception as e:
        logger.warning("image detection failed for %s: %s", path, e)
        return ext == ".pdf"
    return False


def _vlm_concurrency() -> int:
    """How many text-only ingest-LLM calls to run in parallel. Defaults to 4 to
    match a typical vLLM ``--max-num-seqs 4``; raise it (env) if the server
    allows more."""
    try:
        return max(1, min(int(os.getenv("RAG_INGEST_CONCURRENCY", "4") or 4), 16))
    except Exception:
        return 4


def _vlm_mm_concurrency() -> int:
    """How many *multimodal* (image) VLM calls to run in parallel. Serialized
    by default: the VLM shares one GPU budget with the chat LLM, and parallel
    image requests have OOM-killed it in the wild — a killed request returns
    "" and the page/figure is silently lost. Raise via env only if the server
    demonstrably handles it."""
    try:
        return max(1, min(int(os.getenv("PDF_VLM_CONCURRENCY", "1") or 1), 16))
    except Exception:
        return 1


def _docling_threads() -> Optional[int]:
    """Explicit CPU-thread override for Docling, or ``None`` for Docling's default.

    We deliberately do NOT default to ``os.cpu_count()``. Docling opens several
    ONNX sessions (layout, OCR det/cls/rec, tables) that each spawn intra-op
    threads, so a high count oversubscribes the cores and runs *slower* on this
    memory-bound CPU-OCR workload. Leave unset to keep Docling's own default; set
    ``RAG_DOCLING_THREADS`` to the box's physical core count only if a benchmark
    on your hardware actually shows it helps.
    """
    env = os.getenv("RAG_DOCLING_THREADS", "").strip()
    if not env:
        return None
    try:
        return max(1, int(env))
    except ValueError:
        return None


def _docling_pdf_options(**overrides):
    """``PdfPipelineOptions`` with our overrides applied.

    The accelerator thread count is only touched when ``RAG_DOCLING_THREADS`` is
    explicitly set; otherwise Docling's defaults stand untouched. Extra kwargs let
    callers flip specific flags (e.g. the figure converter's image generation).
    """
    from docling.datamodel.pipeline_options import PdfPipelineOptions

    opts = PdfPipelineOptions()
    threads = _docling_threads()
    if threads is not None:
        from docling.datamodel.pipeline_options import AcceleratorOptions

        try:
            from docling.datamodel.pipeline_options import AcceleratorDevice

            device = AcceleratorDevice.CPU
        except Exception:
            device = "cpu"
        opts.accelerator_options = AcceleratorOptions(num_threads=threads, device=device)
    for key, value in overrides.items():
        setattr(opts, key, value)
    return opts


# Per-file list of swallowed extraction failures (a VLM page or ASR segment
# that errored). Set by ``_documents_for_file``: a parse that lost pieces is
# reported as a warning and never written to the parse cache.
_INGEST_FAILURES: "contextvars.ContextVar[Optional[List[str]]]" = contextvars.ContextVar(
    "rag_ingest_failures", default=None
)


_NO_TEXT_ERROR = "no extractable text (empty/unsupported file)"

# Below this much text, two documents sharing it says nothing (two empty
# scans, two cover pages) — no text fingerprint is taken.
_TEXT_FINGERPRINT_MIN_CHARS = 200


def _text_fingerprint(docs) -> Optional[str]:
    """SHA-256 of a document's own text, normalised so that re-saving or
    re-exporting the same content (other bytes, same words) matches.

    Figure captions are left out: they come from a vision model and differ
    between runs of the same file.
    """
    import unicodedata

    parts = [
        d.content or ""
        for d in docs
        if (d.meta or {}).get("modality") != "figure" and not (d.meta or {}).get("image_url")
    ]
    text = unicodedata.normalize("NFKC", "\n".join(parts)).lower()
    text = re.sub(r"[\W_]+", " ", text).strip()
    if len(text) < _TEXT_FINGERPRINT_MIN_CHARS:
        return None
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class _NoText(RuntimeError):
    """A lane produced nothing to index (reported without an exception type)."""


def _concurrent_map(fn, items: List[Any], concurrency: int, on_done=None) -> List[Any]:
    """Map ``fn`` over ``items`` with a bounded thread pool, preserving order.

    Used to fan out the per-page / per-chunk LLM calls at ingest (all blocking
    httpx POSTs, so threads give real speedup). ``on_done(n_completed)`` fires
    after each item finishes for progress. A failing item yields ``None`` so one
    bad page/chunk never sinks the batch.
    """
    items = list(items)
    results: List[Any] = [None] * len(items)
    if not items:
        return results
    from concurrent.futures import ThreadPoolExecutor, as_completed

    workers = max(1, min(concurrency, len(items)))
    completed = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        # Run each task in a copy of this context so nested fan-outs report
        # their failures to the same per-file counter (see _INGEST_FAILURES).
        futs = {ex.submit(contextvars.copy_context().run, fn, it): i for i, it in enumerate(items)}
        for fut in as_completed(futs):
            i = futs[fut]
            try:
                results[i] = fut.result()
            except Exception as e:
                logger.warning("ingest concurrent task %s failed: %s", i, e)
                results[i] = None
                counter = _INGEST_FAILURES.get()
                if counter is not None:
                    counter.append(f"{type(e).__name__}: {e}"[:300])
            completed += 1
            if on_done:
                try:
                    on_done(completed)
                except Exception:
                    pass
    return results


_SECTION_WINDOW = 3  # chunks per fallback "section" when no heading info exists


def _section_key(meta: Dict[str, Any], index: int) -> str:
    """Group key for a chunk: its Docling heading path when available, else a
    sliding window over the chunk order (so neighbours share a parent)."""
    from src.rag_structure import heading_path

    headings = heading_path(meta)
    if isinstance(headings, (list, tuple)) and any(headings):
        return " / ".join(str(h) for h in headings if h)
    return f"win{index // _SECTION_WINDOW}"


def _prefix_context(context: str, content: str) -> str:
    """The text actually embedded when a chunk has a situating context: context
    then the original chunk. No-op when there's no context."""
    context = (context or "").strip()
    return f"{context}\n\n{content}" if context else content


def _retrieval_body(meta: Dict[str, Any], content: str) -> str:
    """Combine displayed text with document identity and hidden visual meaning.

    Figure assets remain separate records so they can be rendered, but a page's
    text vector must also represent what its figures show. This lets retrieval
    select the correct page before companion-image attachment.
    """
    body = (content or "").strip()
    from src.rag_structure import heading_path

    headings = heading_path(meta or {})
    if headings:
        body = f"Section: {' / '.join(str(h) for h in headings)}\n\n{body}"
    filename = str((meta or {}).get("filename") or "").strip()
    if filename:
        body = f"Document: {filename}\n\n{body}" if body else f"Document: {filename}"
    visual = ((meta or {}).get("_visual_context") or "").strip()
    if visual:
        return f"{body}\n\nVisual context from this document:\n{visual}" if body else visual
    return body


def _embed_text(meta: Dict[str, Any], content: str) -> str:
    """The text actually embedded for a chunk: a situating ``context`` prefix
    (Phase 8) + the original content + auto ``aux_terms`` suffix (Phase 9). The
    original ``content`` is what gets stored/displayed/cited — only the embedding
    sees these enrichments."""
    text = _prefix_context((meta or {}).get("context") or "", _retrieval_body(meta or {}, content))
    aux = ((meta or {}).get("aux_terms") or "").strip()
    return f"{text}\n\n{aux}" if aux else text


def _is_primary_retrieval_document(meta: Dict[str, Any]) -> bool:
    """Exclude companion figures, but admit caption-backed synthetic anchors."""
    meta = meta or {}
    return meta.get("modality") != "figure" or meta.get("synthetic_anchor") is True


def _docling_or_markitdown(rag, path: str):
    """Docling first; MarkItDown's Markdown runs through the same chunker."""
    from src.markitdown_runtime import convert_to_markdown, is_markitdown_format

    error = None
    try:
        docs = rag._lane_docling(path)
        if docs:
            return docs
    except Exception as e:
        error = e
    text = convert_to_markdown(path) if is_markitdown_format(path) else None
    if (text or "").strip():
        logger.warning(
            "docling read nothing from %s (%s); using MarkItDown",
            os.path.basename(path),
            error or "empty result",
        )
        return rag._documents_from_text(text)
    if error is not None:
        raise error
    return []


def _openai_chat_url(raw_url: str) -> str:
    """Accept either an OpenAI-compatible base URL or the full chat route."""
    url = (raw_url or "").strip().rstrip("/")
    if not url or url.endswith("/chat/completions"):
        return url
    if url.endswith("/v1"):
        return url + "/chat/completions"
    return url + "/v1/chat/completions"


def _chat_response_text(data: Dict[str, Any]) -> str:
    """Read normal and reasoning-model OpenAI-compatible response shapes."""
    try:
        msg = (data.get("choices") or [{}])[0].get("message") or {}
    except Exception:
        return ""
    value = (
        msg.get("content")
        or msg.get("reasoning_content")
        or msg.get("reasoning")
        or msg.get("thinking")
        or ""
    )
    if isinstance(value, list):
        value = "\n".join(
            str(part.get("text") or "")
            for part in value
            if isinstance(part, dict) and part.get("text")
        )
    return str(value).strip()


def _max_chunk_chars() -> int:
    """Hard safety ceiling for parser-produced chunks.

    Docling normally returns HybridChunker output, but some document shapes (in
    particular slide-deck PDFs with a text layer) can arrive as one whole-file
    Markdown document.  Such a chunk may fit an embedding model's token window
    while still being far too broad for useful retrieval.
    """
    from src.rag_structure import DEFAULT_CHUNK_MAX_CHARS

    try:
        value = int(os.getenv("RAG_MAX_CHUNK_CHARS") or DEFAULT_CHUNK_MAX_CHARS)
        return max(1000, min(value, 20000))
    except Exception:
        return DEFAULT_CHUNK_MAX_CHARS


def _bounded_text_parts(text: str, limit: int) -> List[str]:
    """Split text into bounded, paragraph-aware pieces without dropping text."""
    text = (text or "").strip()
    if not text:
        return []
    if len(text) <= limit:
        return [text]

    parts: List[str] = []
    current = ""
    # PDF text layers commonly use single newlines rather than blank lines.  A
    # line is therefore the safest unit; very long lines are word-wrapped.
    units: List[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if len(line) <= limit:
            units.append(line)
            continue
        words = line.split()
        piece = ""
        for word in words:
            if len(word) > limit:
                if piece:
                    units.append(piece)
                    piece = ""
                units.extend(word[i : i + limit] for i in range(0, len(word), limit))
                continue
            candidate = f"{piece} {word}".strip()
            if piece and len(candidate) > limit:
                units.append(piece)
                piece = word
            else:
                piece = candidate
        if piece:
            units.append(piece)

    for unit in units:
        candidate = f"{current}\n{unit}".strip()
        if current and len(candidate) > limit:
            parts.append(current)
            current = unit
        else:
            current = candidate
    if current:
        parts.append(current)
    return parts


def _split_oversized_chunks(docs):
    """Bound parser-produced chunks for every document format.

    PDF has a page-aware repair first, but Office converters can also collapse a
    whole file into one broad chunk that embeds successfully and retrieves poorly.
    Figure records stay intact because their captions own one renderable asset.
    """
    limit = _max_chunk_chars()
    out = []
    for d in docs:
        content = (d.content or "").strip()
        if (d.meta or {}).get("modality") == "figure" or len(content) <= limit:
            out.append(d)
            continue
        parts = _bounded_text_parts(content, limit)
        if len(parts) <= 1:
            out.append(d)
            continue
        doc_type = type(d)
        for part_no, part in enumerate(parts, start=1):
            meta = dict(d.meta or {})
            meta["chunk_part"] = part_no
            meta["chunk_parts"] = len(parts)
            out.append(doc_type(content=part, meta=meta))
    return out


def _reflow_pdf_text(text: str) -> str:
    """Turn visual PDF line wraps into readable retrieval paragraphs.

    PDF text layers frequently break a sentence at every text-box line and may
    put a hyphen/dash on a line of its own.  Preserve numbered/bulleted blocks,
    but join ordinary wrapped prose so the indexed text does not look like
    arbitrarily split chunks.
    """
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in (text or "").splitlines()]
    lines = [line for line in lines if line]
    if not lines:
        return ""

    paragraphs: List[str] = []
    current = lines[0]
    for line in lines[1:]:
        # PDF generators sometimes emit the separator between two words as its
        # own text object/line. Keep it inside the sentence.
        if line in {"-", "–", "—"}:
            current = f"{current} {line}"
            continue
        # A leading hyphen without a following space is usually a split compound
        # ("Editor" + "-Bereich"), not a Markdown bullet.
        if re.match(r"^[-–—]\S", line):
            current += line
            continue

        starts_numbered = bool(re.match(r"^\d+[.)]\s+", line))
        starts_bullet = bool(re.match(r"^[•*]\s+|^-\s+", line))
        current_is_numbered = bool(re.match(r"^\d+[.)]\s+", current))
        sentence_done = bool(re.search(r"[.!?;:]$", current))
        if starts_numbered or starts_bullet or current_is_numbered or sentence_done:
            paragraphs.append(current)
            current = line
            continue

        separator = "" if current.endswith("/") else " "
        current = f"{current}{separator}{line}"

    if current:
        paragraphs.append(current)
    return "\n\n".join(paragraphs)


def _pdf_text_pages(path: str) -> List[Tuple[int, str]]:
    """Read the visible embedded text layer page-by-page with pypdfium2."""
    try:
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(path)
    except Exception as e:
        logger.warning("pdf chunk repair: cannot open %s: %s", path, e)
        return []

    pages: List[Tuple[int, str]] = []
    try:
        for i in range(len(pdf)):
            page = pdf[i]
            textpage = None
            try:
                textpage = page.get_textpage()
                text = (textpage.get_text_range() or "").replace("\x00", "")
                text = re.sub(r"[ \t]+\r?\n", "\n", text).strip()
                text = _reflow_pdf_text(text)
                if text:
                    pages.append((i + 1, text))
            except Exception as e:
                logger.warning("pdf chunk repair: page %d text failed: %s", i + 1, e)
            finally:
                try:
                    if textpage is not None:
                        textpage.close()
                except Exception:
                    pass
                try:
                    page.close()
                except Exception:
                    pass
    finally:
        try:
            pdf.close()
        except Exception:
            pass
    return pages


def _repair_oversized_pdf_chunks(path: str, docs):
    """Replace a collapsed whole-PDF text chunk with bounded page chunks.

    This is deliberately a narrow repair: it activates only when there is one
    ordinary parser chunk, that chunk exceeds the safety ceiling, and the PDF's
    page text recovers a meaningful share of its content.  Figure and VLM page
    documents are preserved as-is.
    """
    limit = _max_chunk_chars()
    ordinary = [
        d
        for d in docs
        if not (d.meta or {}).get("modality")
        and not (d.meta or {}).get("structure_source")
        and (d.content or "").strip()
    ]
    if len(ordinary) != 1 or len(ordinary[0].content or "") <= limit:
        return docs

    original = ordinary[0]
    pages = _pdf_text_pages(path)
    recovered = sum(len(text) for _page, text in pages)
    if not pages or recovered < max(200, int(len(original.content or "") * 0.35)):
        logger.warning(
            "pdf chunk repair: page text insufficient for %s (%d vs %d chars)",
            path,
            recovered,
            len(original.content or ""),
        )
        return docs

    replacements = []
    doc_type = type(original)
    for page_no, page_text in pages:
        parts = _bounded_text_parts(page_text, limit)
        for part_no, content in enumerate(parts, start=1):
            meta = dict(original.meta or {})
            meta.update(
                {
                    "modality": "pdf_page",
                    "page": page_no,
                    "extraction": "pdf_text_fallback",
                }
            )
            if len(parts) > 1:
                meta["page_part"] = part_no
            replacements.append(doc_type(content=content, meta=meta))

    out = []
    for d in docs:
        if d is original:
            out.extend(replacements)
        else:
            out.append(d)
    logger.warning(
        "pdf chunk repair: replaced one %d-char chunk with %d page chunk(s) for %s",
        len(original.content or ""),
        len(replacements),
        os.path.basename(path),
    )
    return out


def _enrich_uncaptioned_figures(docs) -> None:
    """Make failed figure captions searchable using the figure's page text."""
    page_text: Dict[int, str] = {}
    for d in docs:
        meta = d.meta or {}
        page = meta.get("page")
        if meta.get("modality") != "pdf_page" or not isinstance(page, int):
            continue
        content = (d.content or "").strip()
        if content and len(content) > len(page_text.get(page, "")):
            page_text[page] = content

    for d in docs:
        meta = d.meta or {}
        if meta.get("modality") != "figure":
            continue
        content = (d.content or "").strip()
        caption_source = meta.get("caption_source")
        is_locator = caption_source == "locator" or bool(
            re.fullmatch(r"Figure from .+ \(page \d+\)", content)
        )
        page = meta.get("page")
        context = page_text.get(page, "") if isinstance(page, int) else ""
        if not is_locator or not context:
            continue
        enriched = f"{content}\n\nPage text:\n{context[:2000]}"
        d.content = enriched
        meta["image_caption"] = enriched
        meta["caption_source"] = "page_text_fallback"


def _attach_pdf_visual_context(docs) -> None:
    """Attach each real figure description to its page's retrieval metadata."""
    try:
        cap = max(500, min(int(os.getenv("RAG_VISUAL_CONTEXT_CHARS", "3000")), 8000))
    except Exception:
        cap = 3000

    by_page: Dict[int, List[str]] = {}
    for d in docs:
        meta = d.meta or {}
        page = meta.get("page")
        if meta.get("modality") != "figure" or not isinstance(page, int):
            continue
        # This fallback already consists of the page text; adding it back would
        # duplicate the page without contributing visual meaning.
        if meta.get("caption_source") == "page_text_fallback":
            continue
        caption = (d.content or "").strip()
        if caption:
            by_page.setdefault(page, []).append(caption)

    from src.rag_structure import page_list

    for d in docs:
        meta = d.meta or {}
        if meta.get("modality") != "pdf_page":
            continue
        captions = [c for page in page_list(meta) for c in by_page.get(page, [])]
        if captions:
            meta["_visual_context"] = "\n\n".join(captions)[:cap]


def _attach_office_visual_context(docs) -> None:
    """Make embedded Office images retrievable through their document text."""
    captions = [
        (d.content or "").strip()
        for d in docs
        if (d.meta or {}).get("modality") == "figure" and (d.content or "").strip()
    ]
    if not captions:
        return
    try:
        cap = max(500, min(int(os.getenv("RAG_VISUAL_CONTEXT_CHARS", "3000")), 8000))
    except Exception:
        cap = 3000
    visual = "\n\n".join(captions)[:cap]
    for d in docs:
        if (d.meta or {}).get("modality") != "figure" and (d.content or "").strip():
            d.meta["_visual_context"] = visual


def _mark_synthetic_figure_anchors(docs) -> None:
    """Mark figures whose own caption must act as their retrieval anchor.

    PDF figures normally ride with text from the same page. A captioned figure
    on a page with no text has no such owner, so excluding every figure from
    primary retrieval makes that page undiscoverable. Office archive images do
    not currently carry reliable slide/page provenance; their VLM caption is a
    more precise anchor than arbitrary text elsewhere in the document.

    Locator-only captions and page-text fallbacks are deliberately excluded:
    they contain no independent visual meaning and must never compete as
    standalone answer passages.
    """
    from src.rag_structure import page_list

    text_pages = {
        page
        for d in docs
        if (d.meta or {}).get("modality") != "figure" and (d.content or "").strip()
        for page in page_list(d.meta or {})
        if isinstance(page, int)
    }
    has_document_text = any(
        (d.meta or {}).get("modality") != "figure" and (d.content or "").strip() for d in docs
    )
    for d in docs:
        meta = d.meta or {}
        if (
            meta.get("modality") != "figure"
            or not meta.get("image_url")
            or not (d.content or "").strip()
        ):
            continue
        if meta.get("caption_source") not in {"vlm", "docling"}:
            continue
        page = meta.get("page")
        lacks_precise_text_anchor = (
            meta.get("document_figure") is True
            or (isinstance(page, int) and page not in text_pages)
            or (page is None and not has_document_text)
        )
        if lacks_precise_text_anchor:
            meta["synthetic_anchor"] = True


# Content-hash → blurb cache so re-ingesting unchanged chunks never re-pays the
# LLM. In-process memo backed by Redis (shared across worker forks/restarts when
# REDIS_URL is set); both layers degrade silently if unavailable.
_CONTEXT_CACHE: Dict[str, str] = {}


def _ctx_redis():
    try:
        url = os.getenv("REDIS_URL", "").strip()
        if not url:
            return None
        from redis import Redis

        return Redis.from_url(url)
    except Exception:
        return None


def _ctx_cache_get(h: str) -> Optional[str]:
    if h in _CONTEXT_CACHE:
        # Empty output means the LLM call failed or returned no usable content.
        # It is not a successful cache entry and must be retried on re-ingest.
        return _CONTEXT_CACHE[h] or None
    try:
        r = _ctx_redis()
        if r is not None:
            v = r.get(f"rag:ctx:{h}")
            if v is not None:
                val = v.decode("utf-8", "replace")
                if val:
                    _CONTEXT_CACHE[h] = val
                    return val
    except Exception:
        pass
    return None


def _ctx_cache_set(h: str, blurb: str) -> None:
    if not (blurb or "").strip():
        return
    _CONTEXT_CACHE[h] = blurb
    try:
        r = _ctx_redis()
        if r is not None:
            r.set(f"rag:ctx:{h}", blurb)
    except Exception:
        pass


def _node_symbol(node, src: bytes) -> str:
    """Best-effort symbol name for a tree-sitter definition node."""
    for child in node.children:
        if child.type in _NAME_NODE_TYPES:
            return src[child.start_byte : child.end_byte].decode("utf-8", "replace")
    return ""


def _code_chunks(source: str, language: str):
    """AST-chunk source into ``[(text, symbol), …]`` by function/class/etc.

    Returns ``None`` when tree-sitter or the grammar is unavailable (caller falls
    back to the length splitter), or a list otherwise (possibly empty when the
    file has no top-level definitions). Matched definitions aren't recursed into,
    so a class is one chunk that includes its methods.
    """
    try:
        from tree_sitter_language_pack import get_parser
    except Exception:
        return None
    try:
        parser = get_parser(language)
        tree = parser.parse(source.encode("utf-8"))
    except Exception:
        return None
    src = source.encode("utf-8")
    chunks: List[Tuple[str, str]] = []

    def visit(node):
        for child in node.children:
            if child.type in _DEF_NODE_TYPES:
                text = src[child.start_byte : child.end_byte].decode("utf-8", "replace")
                chunks.append((text, _node_symbol(child, src)))
            else:
                visit(child)

    visit(tree.root_node)
    return chunks


def _extract_imports(source: str) -> List[str]:
    """Best-effort, language-agnostic import lines (for chunk metadata)."""
    return [m.group(0).strip() for m in _IMPORT_RE.finditer(source)][:50]


def _apply_saved_rag_config(cfg: Optional[Dict[str, Any]] = None) -> None:
    """Bridge a RAG pipeline config onto env vars.

    Lets the admin set every endpoint/model from the settings UI instead of
    hardcoding them in the compose file. The separate ingest worker receives the
    values as a snapshot in the job payload (see ``src.rag_worker``) so it stays
    in sync without reading the app DB.

    ``cfg`` is the configuration to apply — for a VectorRAG instance that is
    **its knowledge base's** effective config, not the global block. Passing it
    explicitly matters in the ingest worker: the job has already applied its
    snapshot to the process env, and re-reading the global settings here would
    silently undo every per-base override the job was queued with.
    """
    if cfg is None:
        try:
            from src.settings import get_setting

            cfg = get_setting("rag_pipeline", {})
        except Exception:
            cfg = {}
    if not isinstance(cfg, dict):
        return
    mapping = {
        "embedding_url": "EMBEDDING_URL",
        "embedding_model": "EMBEDDING_MODEL",
        "qdrant_url": "QDRANT_URL",
        "qdrant_api_key": "QDRANT_API_KEY",
        "rerank_url": "RERANK_URL",
        "rerank_model": "RERANK_MODEL",
        "rerank_api_key": "RERANK_API_KEY",
        "sparse_model": "RAG_SPARSE_MODEL",
        "query_prefix": "RAG_QUERY_PREFIX",
        "video_asr_language": "VIDEO_ASR_LANGUAGE",
        "video_asr_prompt": "VIDEO_ASR_PROMPT",
        "image_embed_url": "IMAGE_EMBED_URL",
        "image_embed_model": "IMAGE_EMBED_MODEL",
        # Ingest-time LLM (Contextual Retrieval and other ingest enrichment).
        "llm_url": "RAG_LLM_URL",
        "llm_model": "RAG_LLM_MODEL",
        # Per-page VLM transcription endpoint (image-heavy PDFs).
        "vlm_url": "VLM_URL",
        "vlm_model": "VLM_MODEL",
    }
    for key, env_name in mapping.items():
        value = str(cfg.get(key) or "").strip()
        if value:
            os.environ[env_name] = value
    from src.speech_model import export_env

    export_env(cfg)
    # Boolean toggles set explicitly (not via the truthy-skip loop) so turning
    # one back off actually clears the env in a long-lived app process.
    from src.rag_config import lane_env

    # Extraction lanes ("auto" = on once their endpoint is configured).
    os.environ.update(lane_env(cfg))
    os.environ["VIDEO_ASR_CORRECT_ENABLED"] = "true" if cfg.get("video_asr_correct_enabled") else ""
    os.environ["IMAGE_PIXEL_ENABLED"] = "true" if cfg.get("image_pixel_enabled") else ""
    os.environ["CONTEXTUAL_RETRIEVAL_ENABLED"] = (
        "true" if cfg.get("contextual_retrieval_enabled") else ""
    )
    # Integer counts set explicitly so 0 clears a previously-set value.
    os.environ["RAG_AUTO_KEYWORDS_N"] = str(int(cfg.get("auto_keywords_n") or 0))
    os.environ["RAG_AUTO_QUESTIONS_N"] = str(int(cfg.get("auto_questions_n") or 0))
    os.environ["EXPAND_TO_PARENT_ENABLED"] = "true" if cfg.get("expand_to_parent_enabled") else ""
    os.environ["RAG_PARENT_MAX_CHARS"] = str(int(cfg.get("parent_max_chars") or 0))
    from src.rag_structure import DEFAULT_CHUNK_MAX_CHARS

    os.environ["RAG_MAX_CHUNK_CHARS"] = str(
        int(cfg.get("chunk_max_chars") or DEFAULT_CHUNK_MAX_CHARS)
    )
    os.environ["RAG_CHUNK_OVERLAP_CHARS"] = str(int(cfg.get("chunk_overlap_chars", 200)))
    os.environ["RAG_CONTEXT_WINDOW"] = str(int(cfg.get("context_window", 1)))
    os.environ["RAG_EMBEDDING_TOKENIZER"] = str(cfg.get("embedding_tokenizer") or "")
    os.environ["RAG_EMBEDDING_MAX_TOKENS"] = str(int(cfg.get("embedding_max_tokens") or 0))
    os.environ["RAG_REDACT_PII"] = "true" if cfg.get("redact_pii_enabled") else ""
    os.environ["VIDEO_FRAMES_INTERVAL_SEC"] = str(int(cfg.get("video_frames_interval_sec") or 8))
    os.environ["VIDEO_FRAMES_MAX"] = str(int(cfg.get("video_frames_max") or 300))


def _embed_base_url() -> str:
    """Return the OpenAI-style ``/v1`` base URL for the dense embedder.

    The UI stores the full ``/v1/embeddings`` endpoint (what the legacy direct
    httpx client called); Haystack's OpenAI embedder appends ``/embeddings``
    itself and wants the ``/v1`` base, so strip the suffix.
    """
    url = os.getenv("EMBEDDING_URL", "").strip().rstrip("/")
    if url.endswith("/embeddings"):
        url = url[: -len("/embeddings")]
    return url or "http://localhost:8001/v1"


# FastEmbed sparse embedders are the one *local* model in the pipeline (dense
# embedding and reranking are remote HTTP calls). With one VectorRAG per
# knowledge base they would otherwise be loaded once per base, so they are
# cached per (kind, model) and shared across instances. They are stateless
# w.r.t. the collection, so sharing is safe.
_SPARSE_EMBEDDERS: Dict[Tuple[str, str], Any] = {}
_SPARSE_LOCK = threading.Lock()


# Base language (ISO code or name) → FastEmbed BM25 Snowball language.
_BM25_LANGUAGES: Dict[str, str] = {
    "ar": "arabic",
    "da": "danish",
    "de": "german",
    "el": "greek",
    "en": "english",
    "es": "spanish",
    "fi": "finnish",
    "fr": "french",
    "hu": "hungarian",
    "it": "italian",
    "nb": "norwegian",
    "nl": "dutch",
    "no": "norwegian",
    "pt": "portuguese",
    "ro": "romanian",
    "ru": "russian",
    "sv": "swedish",
    "ta": "tamil",
    "tr": "turkish",
    "deutsch": "german",
}
# What every collection built before per-base languages was stemmed with.
_LEGACY_SPARSE_LANGUAGE = "english"


def bm25_language(value: Optional[str]) -> str:
    """The BM25 stemmer/stopword language for a base language; English when unknown."""
    key = str(value or "").strip().lower().replace("_", "-")
    if key in set(_BM25_LANGUAGES.values()):
        return key
    return _BM25_LANGUAGES.get(key.split("-")[0], _LEGACY_SPARSE_LANGUAGE)


def _is_bm25(model: str) -> bool:
    return "bm25" in (model or "").lower()


def _shared_sparse_embedder(kind: str, model: str, language: Optional[str] = None):
    language = language if _is_bm25(model) else None
    key = (kind, model, language or "")
    emb = _SPARSE_EMBEDDERS.get(key)
    if emb is not None:
        return emb
    with _SPARSE_LOCK:
        emb = _SPARSE_EMBEDDERS.get(key)
        if emb is not None:
            return emb
        from haystack_integrations.components.embedders.fastembed import (
            FastembedSparseDocumentEmbedder,
            FastembedSparseTextEmbedder,
        )

        cls = FastembedSparseTextEmbedder if kind == "text" else FastembedSparseDocumentEmbedder
        # The image ships Qdrant/bm25 in RAG_SPARSE_CACHE_DIR (see Dockerfile), so
        # the first search after a start doesn't fetch it from the HF Hub. Other
        # sparse models are fetched into that folder once and stay for the
        # container's life; unset (local runs), fastembed's default applies.
        emb = cls(
            model=model,
            cache_dir=os.getenv("RAG_SPARSE_CACHE_DIR") or None,
            model_kwargs={"language": language} if language else None,
        )
        emb.warm_up()
        _SPARSE_EMBEDDERS[key] = emb
        return emb


# Calls queue on the server, so waiting beats losing the ranking; this only stops
# a hung reranker from blocking a search forever.
_GREP_CACHE_TTL_S = 60
_GREP_CACHE_MAX_CHUNKS = 20000


def _grep_fields(doc: Any) -> Tuple[str, str, str, str]:
    meta = doc.meta or {}
    source = str(meta.get("source") or meta.get("filename") or "unknown")
    return (
        doc.content or "",
        str(meta.get("context") or ""),
        str(meta.get("aux_terms") or ""),
        str(meta.get("filename") or os.path.basename(source)),
    )


def _grep_hit(doc: Any, pattern: Any) -> Optional[Dict[str, Any]]:
    """One chunk's result row, with the text around the first match; None without one."""
    for field in _grep_fields(doc):
        match = pattern.search(field)
        if not match:
            continue
        start = max(0, match.start() - 90)
        end = match.end() + 130
        meta = doc.meta or {}
        source = str(meta.get("source") or meta.get("filename") or "unknown")
        return {
            "id": doc.id,
            "source": source,
            "filename": str(meta.get("filename") or os.path.basename(source)),
            "seq": meta.get("seq", 0),
            "page": meta.get("page"),
            "modality": meta.get("modality", ""),
            "snippet": (
                ("…" if start > 0 else "")
                + " ".join(field[start:end].split())
                + ("…" if end < len(field) else "")
            ),
        }
    return None


class FailedSearch(list):
    """The empty result of a search that broke, so a caller can tell it from "nothing found"."""

    def __init__(self, error: str):
        super().__init__()
        self.error = error


_RERANK_TIMEOUT_S = 180
_RERANK_FAILURE_WINDOW_S = 3600
_rerank_failures: "deque[Tuple[float, str]]" = deque(maxlen=500)
_rerank_failures_lock = threading.Lock()


def _rerank_failure_reason(error: Exception) -> str:
    # str() of a timeout can be empty, which would read as "no error".
    if "timeout" in type(error).__name__.lower():
        return f"timed out after {_RERANK_TIMEOUT_S} s"
    return str(error) or type(error).__name__


def _record_rerank_failure(reason: str) -> None:
    with _rerank_failures_lock:
        _rerank_failures.append((time.time(), reason))


def clear_rerank_failures() -> None:
    with _rerank_failures_lock:
        _rerank_failures.clear()


def rerank_failure_summary() -> Dict[str, Any]:
    """Failed rerank calls of the last hour across all knowledge bases in this process."""
    cutoff = time.time() - _RERANK_FAILURE_WINDOW_S
    with _rerank_failures_lock:
        recent = [f for f in _rerank_failures if f[0] >= cutoff]
    last_at, last_error = recent[-1] if recent else (None, "")
    return {
        "failures_last_hour": len(recent),
        "last_failed_at": last_at,
        "last_error": last_error,
    }


class VectorRAG:
    """Haystack + Qdrant hybrid RAG. Public API kept stable for callers."""

    # Class-level fallback so the config readers below never depend on
    # ``__init__`` having run — several helpers are also called on instances
    # built with ``object.__new__``. Empty means "no per-base override", so
    # every read falls through to process env. Never mutated in place;
    # ``__init__`` rebinds it per instance.
    _cfg: Dict[str, Any] = {}

    def __init__(
        self,
        persist_directory: str = "data/rag",
        recreate_index: bool = False,
        collection_name: Optional[str] = None,
        config: Optional[Dict[str, Any]] = None,
    ):
        self.persist_directory = persist_directory
        # This base's effective pipeline settings (global defaults + the base's
        # overrides; see src/rag_config.py). Held per instance rather than
        # bridged onto process env, because several bases live in one app
        # process and would otherwise overwrite each other's endpoints. Env
        # stays the fallback — that is what the ingest worker sets per job.
        self._cfg: Dict[str, Any] = dict(config or {})
        # Which Qdrant collection this instance owns. One instance per
        # knowledge base; the default base keeps the historical name so no
        # existing data needs migrating.
        self.collection_name = (collection_name or COLLECTION_NAME).strip() or COLLECTION_NAME
        self.visual_collection_name = self.collection_name + "_visual"
        self._store = None
        self._dim: Optional[int] = None
        self._healthy = False
        self._backend = "qdrant"
        self._last_rerank_error = ""
        self._last_error = ""
        self._sparse_model = _DEFAULT_SPARSE_MODEL
        # Lazily built, cached Haystack components.
        self._retriever = None
        self._dense_q = None
        self._sparse_q = None
        self._dense_d = None
        self._sparse_d = None
        self._docling = None
        self._fig_converter = None
        self._splitter = None
        # Pixel-embedding lane (Phase 5): a raw qdrant-client for the separate
        # visual collection. Built lazily, only when the lane is enabled.
        self._visual_client = None
        self._visual_dim: Optional[int] = None

        Path(self.persist_directory).mkdir(parents=True, exist_ok=True)
        self._initialize_system(recreate_index=recreate_index)

    # ------------------------------------------------------------------
    # Initialization
    # ------------------------------------------------------------------

    def _initialize_system(self, recreate_index: bool = False) -> bool:
        try:
            # This instance's config, so the lane gates and ingest-side helpers
            # that still read env see *this base's* settings.
            _apply_saved_rag_config(self._cfg or None)

            qdrant_url = os.getenv("QDRANT_URL", "").strip()
            if not qdrant_url:
                self._last_error = "QDRANT_URL is not configured (Settings → RAG → Qdrant URL)"
                logger.warning("RAG disabled: %s", self._last_error)
                self._healthy = False
                return False

            self._sparse_model = (
                self._conf("sparse_model", "RAG_SPARSE_MODEL") or _DEFAULT_SPARSE_MODEL
            )

            # Probe the embedding dimension with the SAME Haystack dense embedder
            # that ingestion/search use. Using a separate client (src.embeddings)
            # risks divergence: it took EMBEDDING_URL as a full endpoint and, when
            # that 404'd, silently fell back to a 384-dim local model while the
            # real embedder returned a different size — guaranteeing a Qdrant dim
            # mismatch. Probing through the real embedder also fails loudly if the
            # endpoint is down instead of degrading to a wrong dimension.
            try:
                probe = self._dense_text_embedder().run(text="dimension probe")
                self._dim = len(probe["embedding"])
            except Exception as e:
                raise RuntimeError(
                    f"embedding endpoint unreachable at {self._embed_base()} "
                    f"(model={self._embed_model()}): {e}"
                ) from e
            if not self._dim:
                raise RuntimeError("embedding endpoint returned an empty vector")

            # Qdrant may still be warming up (container "started" ≠ REST ready),
            # so retry the initial connect a few times before giving up. This
            # avoids a spurious "connection refused" when a job fires right after
            # `docker compose up`.
            count = None
            last_exc: Optional[Exception] = None
            for attempt in range(6):
                try:
                    self._store = self._build_store(recreate=recreate_index)
                    count = self._store.count_documents()
                    last_exc = None
                    break
                except ImportError as e:
                    raise RuntimeError(
                        "Haystack/Qdrant RAG dependencies are not installed in this "
                        f"image — rebuild it (docker compose build). Detail: {e}"
                    ) from e
                except Exception as e:
                    msg = str(e).lower()
                    # Embedding dimension changed vs. the existing collection —
                    # not a connection issue, retrying won't help. Tell the user
                    # exactly what to do.
                    if "vector size" in msg or "already exists" in msg:
                        name = self.collection_name
                        raise RuntimeError(
                            f"Embedding dimension mismatch: the '{name}' collection was "
                            f"created with a different vector size than the current "
                            f"embedding model ({self._embed_model()}, "
                            f"dim={self._dim}) returns. Use 'Rebuild index' (or delete "
                            f"the '{name}' collection in Qdrant) and re-index. Detail: {e}"
                        ) from e
                    last_exc = e
                    logger.warning("Qdrant connect attempt %s/6 failed: %s", attempt + 1, e)
                    time.sleep(2)
            if last_exc is not None:
                raise RuntimeError(
                    f"Qdrant connection failed at {qdrant_url} after retries: {last_exc}"
                ) from last_exc

            logger.info(
                "VectorRAG ready (Qdrant hybrid, %s docs, dim=%s, sparse=%s) url=%s",
                count,
                self._dim,
                self._sparse_model,
                qdrant_url,
            )
            self._last_error = ""
            self._healthy = True
            return True
        except Exception as e:
            self._last_error = f"{type(e).__name__}: {e}"
            logger.error(f"VectorRAG init failed: {self._last_error}")
            self._healthy = False
            return False

    # ------------------------------------------------------------------
    # Per-base configuration
    # ------------------------------------------------------------------
    # Every read below prefers this instance's config and falls back to the
    # process env. The fallback is what keeps the ingest worker working
    # unchanged: it runs one job at a time and applies that job's snapshot to
    # its own env before building the RAG.

    def _conf(self, key: str, env: str, default: str = "") -> str:
        value = self._cfg.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        return (os.getenv(env, "") or default).strip() or default

    def _conf_bool(self, key: str, env: str) -> bool:
        if key in self._cfg:
            return bool(self._cfg[key])
        return bool(os.getenv(env, "").strip())

    def _conf_int(self, key: str, env: str, default: int) -> int:
        try:
            if key in self._cfg and self._cfg[key] is not None:
                return int(self._cfg[key])
            return int(os.getenv(env, str(default)) or default)
        except (TypeError, ValueError):
            return default

    def _embed_base(self) -> str:
        """This base's OpenAI-style ``/v1`` embedding base URL."""
        url = self._conf("embedding_url", "EMBEDDING_URL").rstrip("/")
        if url.endswith("/embeddings"):
            url = url[: -len("/embeddings")]
        return url or "http://localhost:8001/v1"

    def _embed_model(self) -> str:
        return self._conf("embedding_model", "EMBEDDING_MODEL") or "qwen3-embed"

    def _image_on(self) -> bool:
        """Pixel-embedding lane, for this base. Needs both the toggle and an
        endpoint — same rule as the module-level ``_image_active``."""
        return self._conf_bool("image_pixel_enabled", "IMAGE_PIXEL_ENABLED") and bool(
            self._conf("image_embed_url", "IMAGE_EMBED_URL")
        )

    def _expand_on(self) -> bool:
        return self._conf_bool("expand_to_parent_enabled", "EXPAND_TO_PARENT_ENABLED")

    def _generation_catalog(self):
        from src.rag_generations import GenerationCatalog

        directory = getattr(self, "persist_directory", None)
        collection = getattr(self, "collection_name", None)
        return GenerationCatalog(directory, collection) if directory and collection else None

    def _register(self):
        """The document register (src/rag_documents.py), shared by all bases."""
        directory = getattr(self, "persist_directory", None)
        if not directory or not getattr(self, "collection_name", None):
            return None
        from src.rag_documents import DocumentRegister

        return DocumentRegister(directory)

    def _parse_cache(self):
        directory = getattr(self, "persist_directory", None)
        if not directory:
            return None
        from src.rag_documents import ParseCache

        return ParseCache(directory)

    def _visible_filter(self, filters=None):
        from src.rag_generations import store_filter

        catalog = self._generation_catalog()
        return store_filter(self._store, catalog.visibility_filter(filters) if catalog else filters)

    def _read_documents(self, filters=None):
        return self._store.filter_documents(filters=self._visible_filter(filters))

    @property
    def last_error(self) -> str:
        return self._last_error

    def _build_store(self, recreate: bool = False):
        from haystack.utils import Secret
        from haystack_integrations.document_stores.qdrant import QdrantDocumentStore

        api_key = os.getenv("QDRANT_API_KEY") or ""
        return QdrantDocumentStore(
            url=os.getenv("QDRANT_URL", "").strip(),
            api_key=Secret.from_token(api_key) if api_key else None,
            index=self.collection_name,
            embedding_dim=self._dim or 1024,
            use_sparse_embeddings=True,
            sparse_idf=True,  # IDF modifier — required for BM25-style sparse
            recreate_index=recreate,
            return_embedding=False,
            wait_result_from_api=True,
        )

    # ------------------------------------------------------------------
    # Cached Haystack components
    # ------------------------------------------------------------------

    def _dense_text_embedder(self):
        if self._dense_q is None:
            from haystack.components.embedders import OpenAITextEmbedder
            from haystack.utils import Secret

            self._dense_q = OpenAITextEmbedder(
                api_key=Secret.from_token(os.getenv("EMBEDDING_API_KEY") or "not-needed"),
                api_base_url=self._embed_base(),
                model=self._embed_model(),
            )
        return self._dense_q

    def _dense_doc_embedder(self):
        if self._dense_d is None:
            from haystack.components.embedders import OpenAIDocumentEmbedder
            from haystack.utils import Secret

            self._dense_d = OpenAIDocumentEmbedder(
                api_key=Secret.from_token(os.getenv("EMBEDDING_API_KEY") or "not-needed"),
                api_base_url=self._embed_base(),
                model=self._embed_model(),
                progress_bar=False,
            )
        return self._dense_d

    # Query and stored sparse vectors must come from the same stemmer, so both
    # use the language the collection was *built* with (recorded in the
    # register), not the one the base is configured for. A language change takes
    # effect when ``rebuild_sparse`` has re-encoded every chunk and flips it.
    _SPARSE_LANGUAGE_TTL = 10.0

    def _configured_sparse_language(self) -> Optional[str]:
        if not _is_bm25(getattr(self, "_sparse_model", _DEFAULT_SPARSE_MODEL)):
            return None
        return bm25_language(self._cfg.get("base_language"))

    def _indexed_sparse_language(self) -> Optional[str]:
        if not _is_bm25(getattr(self, "_sparse_model", _DEFAULT_SPARSE_MODEL)):
            return None
        cached = getattr(self, "_sparse_lang_cache", None)
        if cached and time.monotonic() - cached[0] < self._SPARSE_LANGUAGE_TTL:
            return cached[1]
        register = self._register()
        language = None
        if register is not None:
            language = register.get_meta(self.collection_name, "sparse_language")
            if not language:
                # First sight of this collection: an existing one was built
                # before languages were per base (English); a new, empty one
                # starts with the configured language straight away.
                has_chunks = bool(self._store.count_documents()) if self._store else False
                language = (
                    _LEGACY_SPARSE_LANGUAGE if has_chunks else self._configured_sparse_language()
                )
                register.set_meta(self.collection_name, "sparse_language", language)
        language = language or self._configured_sparse_language()
        self._sparse_lang_cache = (time.monotonic(), language)
        return language

    def _sparse_text_embedder(self, language: Optional[str] = None):
        language = language or self._indexed_sparse_language()
        if self._sparse_q is None or getattr(self, "_sparse_q_lang", None) != language:
            self._sparse_q = _shared_sparse_embedder("text", self._sparse_model, language)
            self._sparse_q_lang = language
        return self._sparse_q

    def _sparse_doc_embedder(self, language: Optional[str] = None):
        language = language or self._indexed_sparse_language()
        if self._sparse_d is None or getattr(self, "_sparse_d_lang", None) != language:
            self._sparse_d = _shared_sparse_embedder("doc", self._sparse_model, language)
            self._sparse_d_lang = language
        return self._sparse_d

    def sparse_status(self) -> Dict[str, Any]:
        """Which language the keyword side is built with vs. configured for."""
        indexed = self._indexed_sparse_language()
        configured = self._configured_sparse_language()
        return {
            "model": getattr(self, "_sparse_model", _DEFAULT_SPARSE_MODEL),
            "indexed_language": indexed,
            "configured_language": configured,
            "stale": bool(indexed and configured and indexed != configured),
        }

    def rebuild_sparse(self, progress_cb=None, batch_size: int = 256) -> Dict[str, Any]:
        """Re-encode every chunk's sparse (BM25) vector in the configured language.

        Only the keyword vectors change: no parsing, no dense embedding, no
        payload rewrite. The collection's recorded language flips once every
        chunk is done, so searches keep matching the stored vectors throughout.
        """
        from haystack import Document

        target = self._configured_sparse_language()
        if not target:
            return {"success": True, "updated": 0, "message": "Sparse model has no language"}
        embedder = self._sparse_doc_embedder(target)
        client = getattr(self._store, "_client", None)
        updated = 0

        def encode(items):
            docs = [Document(content=_embed_text(meta, content)) for content, meta in items]
            return [d.sparse_embedding for d in embedder.run(documents=docs)["documents"]]

        if client is not None and hasattr(client, "update_vectors"):
            from haystack_integrations.document_stores.qdrant.document_store import (
                SPARSE_VECTORS_NAME,
            )
            from qdrant_client.http import models

            total = client.count(self.collection_name, exact=True).count
            offset = None
            while True:
                points, offset = client.scroll(
                    self.collection_name,
                    limit=batch_size,
                    offset=offset,
                    with_payload=True,
                    with_vectors=False,
                )
                if not points:
                    break
                vectors = encode(
                    [
                        (
                            (p.payload or {}).get("content") or "",
                            (p.payload or {}).get("meta") or {},
                        )
                        for p in points
                    ]
                )
                client.update_vectors(
                    self.collection_name,
                    points=[
                        models.PointVectors(
                            id=p.id,
                            vector={
                                SPARSE_VECTORS_NAME: models.SparseVector(
                                    indices=v.indices, values=v.values
                                )
                            },
                        )
                        for p, v in zip(points, vectors)
                    ],
                    wait=True,
                )
                updated += len(points)
                if progress_cb:
                    progress_cb({"processed": updated, "total": total, "indexed_count": 0})
                if offset is None:
                    break
        else:
            # Stores without partial vector updates (tests: in-memory store).
            from dataclasses import replace

            from haystack.document_stores.types import DuplicatePolicy

            docs = self._store.filter_documents()
            vectors = encode([(d.content or "", d.meta or {}) for d in docs])
            self._store.write_documents(
                [replace(d, sparse_embedding=v) for d, v in zip(docs, vectors)],
                policy=DuplicatePolicy.OVERWRITE,
            )
            updated = len(docs)
        register = self._register()
        if register is not None:
            register.set_meta(self.collection_name, "sparse_language", target)
        self._sparse_lang_cache = (time.monotonic(), target)
        return {
            "success": True,
            "updated": updated,
            "language": target,
            "message": f"Re-encoded {updated} chunk(s) for {target} keyword search",
        }

    def _hybrid_retriever(self):
        if self._retriever is None:
            from haystack_integrations.components.retrievers.qdrant import (
                QdrantHybridRetriever,
            )

            self._retriever = QdrantHybridRetriever(document_store=self._store)
        return self._retriever

    @staticmethod
    def _build_filters(
        owner: Optional[str] = None,
        scope: Optional[str] = None,
        exclude_scopes: Optional[List[str]] = None,
        sources: Optional[List[str]] = None,
    ):
        """Combine optional owner/scope constraints into a Haystack-Qdrant filter.

        ``scope`` pins retrieval to one knowledge namespace (e.g. ``"sql"`` for
        the SQL schema files); ``exclude_scopes`` removes namespaces from the
        default knowledge base so SQL-only files never leak into ordinary RAG.
        Documents with no ``scope`` meta are kept by ``exclude_scopes`` (the
        ``not in`` operator can't match an absent field), so legacy chunks stay
        searchable.
        """
        conds = []
        if owner:
            conds.append({"field": "meta.owner", "operator": "==", "value": owner})
        if scope:
            conds.append({"field": "meta.scope", "operator": "==", "value": scope})
        if exclude_scopes:
            conds.append(
                {"field": "meta.scope", "operator": "not in", "value": list(exclude_scopes)}
            )
        if sources:
            # Pin the search to specific documents (search_knowledge `document`).
            conds.append({"field": "meta.source", "operator": "in", "value": list(sources)})
        if not conds:
            return None
        if len(conds) == 1:
            return conds[0]
        return {"operator": "AND", "conditions": conds}

    # ------------------------------------------------------------------
    # Properties
    # ------------------------------------------------------------------

    @property
    def healthy(self) -> bool:
        return self._healthy and self._store is not None

    @property
    def collection(self):
        """Legacy accessor kept for callers; no Chroma collection any more."""
        return None

    # ------------------------------------------------------------------
    # Search — Qdrant hybrid (dense + sparse, RRF) → vLLM rerank
    # ------------------------------------------------------------------

    def search(
        self,
        query: str,
        k: int = 5,
        owner: Optional[str] = None,
        candidate_k: Optional[int] = None,
        scope: Optional[str] = None,
        exclude_scopes: Optional[List[str]] = None,
        sources: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        if not self.healthy:
            return FailedSearch(self._last_error or "the knowledge base is not available")
        if not query or not isinstance(query, str):
            return []
        try:
            from src.rag_structure import DEFAULT_CANDIDATE_TOP_K

            fetch_k = max(int(candidate_k or DEFAULT_CANDIDATE_TOP_K), k)
            # Qwen3-Embedding recommends an instruction prefix on the *query*
            # (e.g. "Instruct: Given a query, retrieve relevant passages\nQuery: ")
            # while documents are embedded without one. Applied to the dense
            # query only; the sparse/BM25 side stays on the raw query terms.
            prefix = self._conf("query_prefix", "RAG_QUERY_PREFIX")
            dense = self._dense_text_embedder().run(text=(prefix + query) if prefix else query)[
                "embedding"
            ]
            sparse = self._sparse_text_embedder().run(text=query)["sparse_embedding"]
            query_filters = self._visible_filter(
                self._build_filters(owner, scope, exclude_scopes, sources)
            )
            response = self._hybrid_retriever().run(
                query_embedding=dense,
                query_sparse_embedding=sparse,
                top_k=fetch_k,
                filters=query_filters,
            )
            docs = response.get("documents", []) or []
            # Ordinary extracted figures/video keyframes are renderable
            # companions, not independent answer passages. Their owning text
            # retrieves them through `_attach_companion_figures`. The narrow
            # exception is a meaningful caption explicitly marked as a
            # synthetic anchor because no precise native text owner exists.
            docs = [d for d in docs if _is_primary_retrieval_document(d.meta or {})]
            candidates = [
                {
                    "id": d.id,
                    "document": d.content or "",
                    # Dense/sparse vectors were built from this enriched view.
                    # Use the same view for reranking and relevance gating, but
                    # retain ``document`` as clean citation/display content.
                    "_retrieval_document": _embed_text(d.meta or {}, d.content or ""),
                    "metadata": dict(d.meta or {}),
                    "similarity": round(float(d.score or 0.0), 6),
                    "search_type": "hybrid",
                }
                for d in docs
            ]
            # Pixel lane (Phase 5): when enabled, fan out to the visual collection
            # and let the cross-encoder reranker merge image hits with text hits.
            # Inert (returns []) when the lane is off — text retrieval unchanged.
            if self._image_on():
                candidates.extend(self._visual_search(query, fetch_k))
            top = self._rerank(query, candidates, k)
            # Small-to-big (Phase 10): attach each hit's surrounding section for
            # injection (citations still point at the matched chunk). No-op off.
            top = self._expand_to_parent(top, filters=query_filters)
            # Companion figures: ride a hit's document figures along with it, so
            # the model receives their image_url even though a caption-only
            # figure chunk rarely wins the ranking by itself.
            top = self._attach_companion_figures(query, top)
            logger.info("Qdrant hybrid search for '%s': %s results", query[:60], len(top))
            return top
        except Exception as e:
            logger.error(f"search failed: {e}")
            return FailedSearch(f"{type(e).__name__}: {e}")

    # How far (seconds) a video keyframe may sit outside a transcript hit's
    # time window and still ride along as its companion.
    _COMPANION_TIME_WINDOW_SEC = 120.0

    @staticmethod
    def _chunk_page(meta: Dict[str, Any]) -> Optional[int]:
        """Best-effort page number for a chunk: the explicit ``page`` key (VLM
        page / figure chunks) or the first Docling provenance page."""
        page = (meta or {}).get("page")
        if page is None:
            page = (meta or {}).get("page_number")
        if isinstance(page, (int, float)) and not isinstance(page, bool):
            return int(page)
        try:
            return int((meta or {})["dl_meta"]["doc_items"][0]["prov"][0]["page_no"])
        except Exception:
            return None

    def _figures_for_source(self, source: str) -> List[Any]:
        """All ``modality == 'figure'`` chunks indexed for one source file."""
        try:
            return self._read_documents(
                filters={
                    "operator": "AND",
                    "conditions": [
                        {"field": "meta.source", "operator": "==", "value": source},
                        {"field": "meta.modality", "operator": "==", "value": "figure"},
                    ],
                }
            )
        except Exception as e:
            logger.warning("companion figures: lookup failed for %s: %s", source, e)
            return []

    def _attach_companion_figures(
        self, query: str, results: List[Dict[str, Any]]
    ) -> List[Dict[str, Any]]:
        """Attach each hit's document figures to the result set (small-to-big
        for images).

        A figure chunk's only searchable text is its short VLM caption, so it
        almost never outranks prose or ASR transcript chunks — the model then
        answers from the page text without ever receiving the figure's
        ``image_url``, and has nothing it could display inline. Instead of
        requiring figures to win the ranking, ride them along with the text
        that did: same page when the hit has one, keyframes near the segment's
        time window for video hits, otherwise the whole document's figures.

        There is no cap on how many figures ride along — each companion is
        reranked against the query on its own caption, so the chat-side
        ``rerank_min_score`` threshold decides per figure whether it stays.
        Every companion carries ``anchor_id`` (the id of the text hit it rode
        in with) so the chat side can drop figures whose anchoring text didn't
        survive the relevance gate. Without a reranker the companions fall
        back to inheriting their anchor's scores, as before. Best-effort —
        any failure returns the results unchanged."""
        out = list(results)
        try:
            seen = {(r.get("metadata") or {}).get("image_url") for r in results}
            by_source: Dict[str, List[Any]] = {}
            companions: List[Dict[str, Any]] = []
            anchor_scores: Dict[str, Dict[str, Any]] = {}
            for r in results:
                meta = r.get("metadata") or {}
                if meta.get("image_url"):
                    continue  # already a figure hit
                source = str(meta.get("source") or "")
                if not source:
                    continue
                if source not in by_source:
                    by_source[source] = self._figures_for_source(source)
                # A shared path can exist for different owners/scopes. Figure
                # companions must belong to the same published source as the hit.
                figs = [
                    f
                    for f in by_source[source]
                    if all(
                        (f.meta or {}).get(key) == meta.get(key)
                        for key in ("owner", "scope", "ingest_generation")
                    )
                ]
                page = self._chunk_page(meta)
                start, end = meta.get("start"), meta.get("end")
                if page is not None:
                    figs = [
                        f
                        for f in figs
                        if self._chunk_page(f.meta or {}) == page
                        or (f.meta or {}).get("document_figure") is True
                    ]
                elif isinstance(start, (int, float)) and isinstance(end, (int, float)):
                    # Video hit: keyframes near the segment's time window,
                    # nearest first.
                    win = self._COMPANION_TIME_WINDOW_SEC
                    figs = [
                        f
                        for f in figs
                        if isinstance((f.meta or {}).get("start"), (int, float))
                        and (start - win) <= f.meta["start"] <= (end + win)
                    ]
                    figs.sort(key=lambda f: abs(f.meta["start"] - start))
                anchor_id = r.get("id")
                anchor_scores[anchor_id] = {
                    "similarity": r.get("similarity"),
                    "rerank_score": r.get("rerank_score"),
                }
                for f in figs:
                    url = (f.meta or {}).get("image_url")
                    if not url or url in seen:
                        continue
                    seen.add(url)
                    companions.append(
                        {
                            "id": f.id,
                            "document": f.content or "",
                            "metadata": dict(f.meta or {}),
                            "similarity": None,
                            "rerank_score": None,
                            "search_type": "figure_companion",
                            "anchor_id": anchor_id,
                        }
                    )
            if companions:
                # Score each companion on its own caption so the chat-side
                # threshold filters figures individually — one relevant figure
                # on a page must not drag its neighbors into the answer.
                scored = self._rerank(query, companions, len(companions))
                if any(c.get("rerank_score") is not None for c in scored):
                    companions = scored
                else:
                    # No reranker (or it failed): inherit the anchor's scores
                    # so the figure still survives alongside its text.
                    for c in companions:
                        c.update(anchor_scores.get(c.get("anchor_id")) or {})
                out.extend(companions)
                logger.info("companion figures: attached %s figure(s)", len(companions))
        except Exception as e:
            logger.warning("companion figures failed: %s", e)
            return results
        return out

    def _rerank(self, query: str, candidates: List[Dict[str, Any]], k: int) -> List[Dict[str, Any]]:
        url = self._conf("rerank_url", "RERANK_URL")
        if not url or not candidates:
            return candidates[:k]
        try:
            import httpx

            model = self._conf("rerank_model", "RERANK_MODEL")
            docs = [c.get("_retrieval_document") or c.get("document", "") for c in candidates]
            payload: Dict[str, Any] = {"query": query, "documents": docs}
            if model:
                payload["model"] = model
            headers = (
                {"Authorization": f"Bearer {self._conf('rerank_api_key', 'RERANK_API_KEY')}"}
                if self._conf("rerank_api_key", "RERANK_API_KEY")
                else {}
            )
            resp = httpx.post(url, json=payload, headers=headers, timeout=_RERANK_TIMEOUT_S)
            if resp.status_code == 400:
                # A single document over the model's window fails the whole batch.
                # Scoring its start beats losing the reranking of every candidate;
                # vLLM truncates on request, an endpoint that can't still answers 4xx.
                resp = httpx.post(
                    url,
                    json={**payload, "truncate_prompt_tokens": -1},
                    headers=headers,
                    timeout=_RERANK_TIMEOUT_S,
                )
            resp.raise_for_status()
            data = resp.json()
            raw = data.get("results") or data.get("data") or []
            ranked = []
            for item in raw:
                idx = item.get("index")
                score = item.get("relevance_score", item.get("score"))
                if isinstance(idx, int) and 0 <= idx < len(candidates):
                    c = dict(candidates[idx])
                    c["rerank_score"] = score
                    if score is not None:
                        c["similarity"] = round(float(score), 4)
                    ranked.append(c)
            if ranked:
                self._last_rerank_error = ""
                # Sort before truncating. A Cohere-style /rerank endpoint returns
                # results already sorted by relevance, but a /score-style one
                # returns them in INPUT order with scores attached — and then
                # `[:k]` keeps the first k *retrieval* hits instead of the best k,
                # silently turning the reranker into a no-op that only relabels
                # scores. Everything downstream (rerank_min gate, emission order in
                # ChatProcessor.retrieve) trusts this order, so normalize it here.
                # None scores sort last: they carry no relevance signal.
                ranked.sort(
                    key=lambda c: (
                        c.get("rerank_score") is not None,
                        float(c.get("rerank_score") or 0.0),
                    ),
                    reverse=True,
                )
                return ranked[:k]
            reason = "Rerank response contained no ranked results"
        except Exception as e:
            reason = _rerank_failure_reason(e)
        # The search still answers in hybrid order, so nothing else would show that
        # the ranking got worse. Each hit carries the reason because concurrent
        # searches share this instance and can't read it back from there.
        self._last_rerank_error = reason
        _record_rerank_failure(reason)
        logger.warning("Rerank failed, using hybrid ranking: %s", reason)
        return [{**c, "rerank_error": reason} for c in candidates[:k]]

    def test_reranker(self) -> Dict[str, Any]:
        url = self._conf("rerank_url", "RERANK_URL")
        if not url:
            return {"configured": False, "ok": False, "message": "RERANK_URL is not configured"}
        try:
            import httpx

            model = self._conf("rerank_model", "RERANK_MODEL")
            payload: Dict[str, Any] = {
                "query": "alpha",
                "documents": ["alpha beta", "unrelated gamma"],
            }
            if model:
                payload["model"] = model
            headers = (
                {"Authorization": f"Bearer {self._conf('rerank_api_key', 'RERANK_API_KEY')}"}
                if self._conf("rerank_api_key", "RERANK_API_KEY")
                else {}
            )
            resp = httpx.post(url, json=payload, headers=headers, timeout=20)
            resp.raise_for_status()
            data = resp.json()
            raw = data.get("results") or data.get("data") or []
            ok = any(isinstance(item, dict) and isinstance(item.get("index"), int) for item in raw)
            return {
                "configured": True,
                "ok": bool(ok),
                "model": model,
                "message": "Reranker reachable"
                if ok
                else "Reranker response did not include indexed results",
            }
        except Exception as e:
            return {
                "configured": True,
                "ok": False,
                "model": self._conf("rerank_model", "RERANK_MODEL"),
                "message": str(e),
            }

    # ------------------------------------------------------------------
    # Ingestion — Docling HybridChunker → dense+sparse embed → Qdrant
    # ------------------------------------------------------------------

    def _write_documents(self, docs, preserve_ids=False, replace_sources=False) -> int:
        if not docs:
            return 0
        from haystack.components.writers import DocumentWriter
        from haystack.document_stores.types import DuplicatePolicy

        from src.rag_token_budget import bound_documents, embedding_counter

        tokenizer_name = self._conf("embedding_tokenizer", "RAG_EMBEDDING_TOKENIZER")
        count, token_limit = embedding_counter(
            tokenizer_name, self._conf_int("embedding_max_tokens", "RAG_EMBEDDING_MAX_TOKENS", 0)
        )
        if count:
            docs = bound_documents(docs, _embed_text, count, token_limit, preserve_ids)
            for document in docs:
                document.meta.update(
                    embedding_tokenizer=tokenizer_name, embedding_max_tokens=token_limit
                )
            if not preserve_ids:
                # Batch callers can submit independent source documents.
                from collections import defaultdict

                groups = defaultdict(list)
                for document in docs:
                    key = document.meta.get("document_id") or document.id
                    groups[key].append(document)
                docs = []
                for parts in groups.values():
                    self._assign_sections(parts)
                    docs.extend(parts)

        # Embed copies: a failed endpoint or a component that copies Documents
        # must never leave the stored/cited content enriched or half-mutated.
        from copy import deepcopy
        from dataclasses import replace

        originals = {d.id: d.content for d in docs}
        embedding_docs = [
            replace(d, content=_embed_text(d.meta or {}, d.content), meta=deepcopy(d.meta))
            for d in docs
        ]
        embedded = self._dense_doc_embedder().run(documents=embedding_docs)["documents"]
        embedded = self._sparse_doc_embedder().run(documents=embedded)["documents"]
        if {d.id for d in embedded} != set(originals):
            raise RuntimeError("Embedding pipeline returned incomplete or unexpected documents.")
        docs = [replace(d, content=originals[d.id]) for d in embedded]
        writer = DocumentWriter(document_store=self._store, policy=DuplicatePolicy.OVERWRITE)
        catalog = self._generation_catalog() if replace_sources else None
        if catalog:
            import json
            from collections import defaultdict

            from src.rag_generations import identity

            groups = defaultdict(list)
            for doc in docs:
                groups[json.dumps(identity(doc.meta), sort_keys=True)].append(doc)
            for parts in groups.values():
                if parts[0].meta.get("source"):
                    catalog.publish(parts, self._store, lambda batch: writer.run(documents=batch))
                else:
                    writer.run(documents=parts)
        else:
            writer.run(documents=docs)
        return len(docs)

    def _contextual_blurb(self, full_doc: str, chunk: str) -> str:
        """Ask the ingest LLM for a 1–2 sentence context situating ``chunk``
        within ``full_doc``. Best-effort: returns "" on any error/misconfig so
        ingest never blocks on it."""
        url = _openai_chat_url(os.getenv("RAG_LLM_URL", ""))
        if not url:
            return ""
        try:
            import httpx

            model = os.getenv("RAG_LLM_MODEL", "").strip()
            sys_prompt = (
                "Give a short 1–2 sentence context that situates the chunk within the "
                "document, to improve search retrieval. Write in the same language as "
                "the chunk (German for German source text). Output ONLY the context."
            )
            user_prompt = (
                f"<document>\n{full_doc[:6000]}\n</document>\n\n"
                f"<chunk>\n{chunk[:3000]}\n</chunk>\n\nContext:"
            )
            payload: Dict[str, Any] = {
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": 0.0,
                "max_tokens": 120,
                # No chain-of-thought needed for a one-line blurb — skip it on
                # Qwen3/vLLM so each per-chunk call is faster. Ignored by servers
                # that don't support the flag.
                "chat_template_kwargs": {"enable_thinking": False},
            }
            if model:
                payload["model"] = model
            headers = {}
            if os.getenv("RAG_LLM_API_KEY"):
                headers["Authorization"] = f"Bearer {os.getenv('RAG_LLM_API_KEY')}"
            resp = httpx.post(url, json=payload, headers=headers, timeout=60)
            resp.raise_for_status()
            return _chat_response_text(resp.json())
        except Exception as e:
            logger.warning("contextual blurb failed: %s", e)
            return ""

    def _apply_contextual(self, docs) -> None:
        """Stash a situating ``context`` blurb in each chunk's meta (used by
        ``_write_documents`` to enrich the embedding). Cached by content hash so
        re-ingesting unchanged chunks makes zero LLM calls. No-op when off."""
        if not _contextual_active() or not docs:
            return
        full = "\n\n".join(_retrieval_body(d.meta or {}, d.content or "") for d in docs)[:8000]

        def _one(d):
            chunk = _retrieval_body(d.meta or {}, d.content or "")
            if not chunk.strip():
                return
            h = hashlib.sha256(("ctx-v2\x00" + chunk).encode("utf-8")).hexdigest()
            blurb = _ctx_cache_get(h)
            if blurb is None:
                blurb = self._contextual_blurb(full, chunk)
                _ctx_cache_set(h, blurb)
            if blurb:
                d.meta["context"] = blurb
            else:
                d.meta["context_error"] = (
                    "Ingest LLM returned no context; check its URL, model, and worker logs."
                )

        # One LLM call per chunk — fan out so a multi-chunk doc isn't serialized.
        _concurrent_map(_one, docs, _vlm_concurrency())

    def _auto_terms(self, chunk: str) -> str:
        """Ask the ingest LLM for keywords/synonyms and likely questions for a
        chunk (RagFlow-style recall boost). Best-effort: "" on error."""
        url = _openai_chat_url(os.getenv("RAG_LLM_URL", ""))
        if not url:
            return ""
        nk = _env_int("RAG_AUTO_KEYWORDS_N")
        nq = _env_int("RAG_AUTO_QUESTIONS_N")
        try:
            import httpx

            wants = []
            format_lines = []
            if nk > 0:
                wants.append(f"exactly {nk} keywords or synonyms")
                format_lines.append("Keywords:\n- one keyword per line")
            if nq > 0:
                wants.append(f"exactly {nq} likely user questions this chunk answers")
                format_lines.append("Questions:\n- one question per line")
            sys_prompt = (
                f"From the chunk, produce {' and '.join(wants)} to improve search recall. "
                "Write in the same language as the chunk (German for German source text). "
                "Use these sections and no preamble:\n" + "\n".join(format_lines)
            )
            payload: Dict[str, Any] = {
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": f"<chunk>\n{chunk[:3000]}\n</chunk>"},
                ],
                "temperature": 0.0,
                "max_tokens": 220,
                # Keyword/question generation needs no reasoning pass — skip it.
                "chat_template_kwargs": {"enable_thinking": False},
            }
            model = os.getenv("RAG_LLM_MODEL", "").strip()
            if model:
                payload["model"] = model
            headers = {}
            if os.getenv("RAG_LLM_API_KEY"):
                headers["Authorization"] = f"Bearer {os.getenv('RAG_LLM_API_KEY')}"
            resp = httpx.post(url, json=payload, headers=headers, timeout=60)
            resp.raise_for_status()
            return _chat_response_text(resp.json())
        except Exception as e:
            logger.warning("auto-keywords failed: %s", e)
            return ""

    def _apply_autokeywords(self, docs) -> None:
        """Stash auto keywords/questions in each chunk's meta ``aux_terms`` (used
        by ``_write_documents`` for the embedding only — never shown in the
        citation snippet). Cached by content hash + the configured counts."""
        if not _autokw_active() or not docs:
            return
        tag = (
            f"akw-v3\x00{_env_int('RAG_AUTO_KEYWORDS_N')}\x00{_env_int('RAG_AUTO_QUESTIONS_N')}\x00"
        )

        def _one(d):
            chunk = _retrieval_body(d.meta or {}, d.content or "")
            if not chunk.strip():
                return
            h = hashlib.sha256((tag + chunk).encode("utf-8")).hexdigest()
            terms = _ctx_cache_get(h)
            if terms is None:
                terms = self._auto_terms(chunk)
                _ctx_cache_set(h, terms)
            if terms:
                d.meta["aux_terms"] = terms
            else:
                d.meta["aux_terms_error"] = (
                    "Ingest LLM returned no keywords/questions; check its URL, model, "
                    "and worker logs."
                )

        # One LLM call per chunk — fan out so a multi-chunk doc isn't serialized.
        _concurrent_map(_one, docs, _vlm_concurrency())

    def _assign_sections(self, docs) -> None:
        """Tag each chunk with ``seq`` (order in the doc) and a ``section_id``
        shared by its siblings, so retrieval can expand a small matched chunk to
        its surrounding section (Phase 10). Always runs (cheap metadata) so the
        expansion toggle works without a re-index discipline beyond this build."""
        from src.rag_structure import assign_sections

        assign_sections(docs)

    def _expand_to_parent(
        self, results: List[Dict[str, Any]], filters=None
    ) -> List[Dict[str, Any]]:
        """Small-to-big: for each hit, attach an ``expanded`` field holding its
        whole section (sibling chunks with the same ``section_id``, in ``seq``
        order, capped). The matched chunk stays the citation; only the *injected*
        context grows. No-op (no ``expanded`` key) when disabled."""
        if not self._expand_on() or not results or self._store is None:
            return results
        from src.rag_structure import expand_context

        cap = self._conf_int("parent_max_chars", "RAG_PARENT_MAX_CHARS", 12000) or 12000
        window = max(0, min(10, self._conf_int("context_window", "RAG_CONTEXT_WINDOW", 1)))
        try:
            return expand_context(self._store, results, cap, window, filters)
        except Exception as e:
            logger.warning("Haystack context expansion failed: %s", e)
            return results

    def _route_lane(self, path: str) -> str:
        """Which extraction lane a file takes (see ``_documents_for_file``)."""
        from src.docling_runtime import is_docling_format

        ext = Path(path).suffix.lower()
        if ext in _AV_EXTS:
            return "av"
        if _code_active() and ext in _CODE_LANGS:
            return "code"
        if _pdf_vlm_active() and ext in _VLM_DOC_EXTS and _file_has_images(path):
            return "pdf_vlm" if ext == ".pdf" else "office_vlm"
        if ext in _OPENDOCUMENT_EXTS:
            return "opendocument"
        if ext in {".md", ".markdown", ".txt"}:
            return "text"
        if ext == ".xls":
            return "xls"
        if is_docling_format(path):
            return "docling"
        from src import rag_formats as rf

        if ext in rf.EMAIL_EXTS:
            return "email"
        if ext in rf.SUBTITLE_EXTS:
            return "subtitle"
        if ext in rf.LEGACY_OFFICE or ext in rf.MACRO_OFFICE:
            return "convert"
        if ext in rf.ARCHIVE_EXTS:
            return "archive"
        if ext in _TEXT_EXTS or ext in _CODE_LANGS:
            return "text"
        # Anything else: text when it reads as text, otherwise MarkItDown — a
        # binary file must never be indexed as garbage characters.
        return "text" if rf.looks_like_text(path) else "markitdown"

    def _run_lane(self, lane: str, path: str, meta: Dict[str, Any], stage_cb=None):
        if lane in ("email", "subtitle", "convert", "markitdown", "archive"):
            return self._run_format_lane(lane, path, meta, stage_cb)
        if lane == "av":
            return self._lane_av(path, meta, stage_cb=stage_cb)
        if lane == "code":
            return self._lane_code(path, _CODE_LANGS[Path(path).suffix.lower()])
        if lane == "pdf_vlm":
            return self._lane_pdf_vlm(path, meta, stage_cb=stage_cb)
        if lane == "office_vlm":
            return self._lane_office_vlm(path, meta, stage_cb=stage_cb)
        if lane == "opendocument":
            return self._lane_opendocument(path)
        if lane == "xls":
            return self._lane_xls(path)
        if lane == "docling":
            return _docling_or_markitdown(self, path)
        return self._lane_text(path)

    def _run_format_lane(self, lane: str, path: str, meta: Dict[str, Any], stage_cb=None):
        """Lanes for formats handled in src/rag_formats.py."""
        from haystack.dataclasses import Document

        from src import rag_formats as rf

        try:
            if lane == "email":
                text, header = rf.email_text(path)
                return [Document(content=text, meta=header)] if text.strip() else []
            if lane == "subtitle":
                raw = Path(path).read_text(encoding="utf-8-sig", errors="replace")
                return [
                    Document(content=text, meta={"modality": "video", "start": s, "end": e})
                    for s, e, text in rf.subtitle_segments(rf.subtitle_cues(raw))
                ]
            if lane == "convert":
                with rf.Workdir() as work:
                    copy = rf.converted_copy(path, work)
                    inner = self._route_lane(copy)
                    return self._run_lane(inner, copy, meta, stage_cb=stage_cb)
            if lane == "markitdown":
                from src.markitdown_runtime import convert_to_markdown

                text = convert_to_markdown(path)
                if not (text or "").strip():
                    raise _NoText(
                        f"Unsupported format ({Path(path).suffix or 'no extension'}): "
                        "no text could be extracted"
                    )
                return self._documents_from_text(text)
            if lane == "archive":
                raise rf.FormatError("Archives are unpacked, not read as one document")
        except rf.FormatError as e:
            raise _NoText(str(e)) from e
        raise ValueError(f"unknown lane {lane}")

    def _lane_fingerprint(self, lane: str, meta: Dict[str, Any]) -> Optional[str]:
        """Cache key part for a lane's output, or None for lanes too cheap to cache.

        Lists only what changes the *extracted* content; chunking, enrichment
        and embedding settings belong to ``_derive_fingerprint`` and never
        invalidate a parse.
        """
        from src import rag_documents as rd

        keys = _LANE_CACHE_ENV.get(lane)
        if keys is None:
            return None
        values: Dict[str, Any] = {k: os.getenv(k, "") for k in keys}
        values["lane"] = lane
        values["v"] = rd.LANE_CACHE_VERSION
        if lane == "av":
            from src.speech_model import speech_model

            values["deeplink"] = meta.get("video_url") or meta.get("url") or ""
            # the one that answers, so that another model transcribes anew
            values["VIDEO_ASR_MODEL"] = speech_model(os.getenv("VIDEO_ASR_URL", ""))
        if lane in ("docling", "pdf_vlm", "office_vlm", "convert"):
            try:
                from importlib.metadata import version

                values["docling"] = version("docling")
            except Exception:
                values["docling"] = ""
        if lane in ("docling", "convert"):
            values["structure"] = rd.DOCLING_STRUCTURE_VERSION
        return rd.fingerprint(values)

    def _derive_fingerprint(self, meta: Dict[str, Any]) -> Dict[str, Any]:
        """Everything after extraction that changes what gets stored/embedded."""
        from src import rag_documents as rd
        from src.rag_structure import DEFAULT_CHUNK_MAX_CHARS

        redact = meta.get("redact_pii")
        return {
            "v": rd.DERIVE_VERSION,
            "chunk": self._conf_int(
                "chunk_max_chars", "RAG_MAX_CHUNK_CHARS", DEFAULT_CHUNK_MAX_CHARS
            ),
            "overlap": self._conf_int("chunk_overlap_chars", "RAG_CHUNK_OVERLAP_CHARS", 200),
            "embed": self._conf("embedding_model", "EMBEDDING_MODEL"),
            "sparse": getattr(self, "_sparse_model", _DEFAULT_SPARSE_MODEL),
            "tokenizer": self._conf("embedding_tokenizer", "RAG_EMBEDDING_TOKENIZER"),
            "max_tokens": self._conf_int("embedding_max_tokens", "RAG_EMBEDDING_MAX_TOKENS", 0),
            "contextual": os.getenv("RAG_LLM_MODEL", "") if _contextual_active() else "",
            "autokw": [
                _env_int("RAG_AUTO_KEYWORDS_N"),
                _env_int("RAG_AUTO_QUESTIONS_N"),
                os.getenv("RAG_LLM_MODEL", "") if _autokw_active() else "",
            ],
            "redact": bool(redact) if redact is not None else bool(os.getenv("RAG_REDACT_PII")),
            "hidden": os.getenv("PDF_HIDDEN_TEXT_FILTER", ""),
            "pixel": os.getenv("IMAGE_EMBED_MODEL", "") if self._image_on() else "",
        }

    def _extract(
        self,
        path: str,
        meta: Dict[str, Any],
        stage_cb=None,
        sha: Optional[str] = None,
        reparse: bool = False,
        report: Optional[Dict[str, Any]] = None,
    ):
        """Run a file's lane, through the parse cache when its content hash is known."""
        lane = self._route_lane(path)
        lane_fp = self._lane_fingerprint(lane, meta)
        cache = self._parse_cache() if sha and lane_fp else None
        if report is not None:
            report.update(lane=lane, lane_fingerprint=lane_fp or "", parse_cached=False)
        if cache is not None and not reparse:
            cached = cache.get(sha, lane_fp)
            if cached is not None:
                if report is not None:
                    report["parse_cached"] = True
                return cached
        failures: List[str] = []
        token = _INGEST_FAILURES.set(failures)
        try:
            docs = self._run_lane(lane, path, meta, stage_cb=stage_cb)
        finally:
            _INGEST_FAILURES.reset(token)
        if report is not None:
            report["failures"] = failures
        # A parse that lost pages/segments to endpoint errors is kept for this
        # ingest but never cached: the next re-index should retry them.
        if cache is not None and docs and not failures:
            cache.put(sha, lane_fp, docs)
        return docs

    def _documents_for_file(
        self,
        path: str,
        meta: Dict[str, Any],
        stage_cb=None,
        *,
        sha: Optional[str] = None,
        reparse: bool = False,
        report: Optional[Dict[str, Any]] = None,
    ):
        """Route a file to its modality lane → Haystack Documents with metadata.

        The single ingest chokepoint for both UI uploads and dir/API ingest. A
        small dispatch keeps each modality's handling isolated and testable:
          * audio/video → ``_lane_av`` (opt-in ASR; rejects when disabled)
          * image-bearing PDF/Office (VLM lane on) → ``_lane_pdf_vlm`` /
            ``_lane_office_vlm`` (vision transcription; auto-selected only when
            the file actually has images)
          * rich docs/images → ``_lane_docling`` (structure from Docling JSON)
          * plain text/code/json → ``_lane_text`` (structure from Markdown headings)

        Every lane ends in ``split_documents``, the one chunker for all formats.

        ``stage_cb(done, total)`` is forwarded to the slow VLM lanes so the queue
        can show per-page/per-image progress instead of just 0%→done.

        With ``sha`` (the file's content hash) the lane output goes through the
        parse cache; ``reparse`` bypasses it. ``report`` receives the lane,
        whether the parse came from cache, and swallowed extraction failures.
        """
        ext = Path(path).suffix.lower()
        docs = self._extract(path, meta, stage_cb, sha=sha, reparse=reparse, report=report)
        if report is not None:
            report["text_sha256"] = _text_fingerprint(docs)

        # Defensive PDF repair: a Docling/HybridChunker integration regression
        # must not turn a multi-page document into one whole-file retrieval hit.
        if ext == ".pdf":
            docs = _repair_oversized_pdf_chunks(path, docs)
            _enrich_uncaptioned_figures(docs)
        # Ingest guards: strip text that is invisible on the rendered page
        # (PDF prompt-injection channel — extractors read it, humans can't),
        # then optionally redact PII before anything reaches the index. The
        # per-file ``redact_pii`` metadata (set at upload time) overrides the
        # global toggle in either direction.
        if ext == ".pdf":
            docs = _strip_hidden_pdf_text(path, docs)
        redact_override = meta.get("redact_pii")
        docs = _redact_docs(docs, None if redact_override is None else bool(redact_override))
        # Guard raw extracted text before assigning offsets/relationships. Every
        # modality now passes through the same Haystack character splitter once.
        docs = self._split_extracted_documents(docs)
        if ext == ".pdf":
            # Page vectors retrieve over both visible text and the meaning of
            # their same-page figures, while figures remain separate renderable
            # assets. Run after redaction so hidden embedding text is also safe.
            _attach_pdf_visual_context(docs)
        elif ext in _OOXML_DOC_EXTS | _OPENDOCUMENT_EXTS:
            _attach_office_visual_context(docs)
        _mark_synthetic_figure_anchors(docs)

        # Caller metadata (source/filename/owner/scope …) is layered on top; the
        # lane only owns keys the caller doesn't set (e.g. start/end/modality),
        # which ``update`` preserves because they're absent from ``meta``.
        for d in docs:
            d.meta.update(meta)
            d.meta.setdefault("source", path)
            d.meta.setdefault("filename", os.path.basename(path))

        # Pixel lane (Phase 5): for images, ADDITIONALLY embed the pixels into
        # the visual collection — on top of the OCR/text docs above, not instead.
        # Uses the OCR text as the visual point's caption. No-op unless enabled.
        if ext in _IMAGE_EXTS and self._image_on():
            caption = " ".join((d.content or "") for d in docs)[:2000]
            self._write_image_pixel(path, meta, caption)

        # Parent/child sections (Phase 10): tag seq + section_id so retrieval can
        # expand a small chunk to its surrounding section. Always on (metadata).
        self._assign_sections(docs)
        # Contextual Retrieval (Phase 8): tag each chunk with a situating blurb
        # (used at embed time, original text preserved). No-op unless enabled.
        self._apply_contextual(docs)
        # Auto keywords/questions (Phase 9): tag each chunk with extra search
        # terms (embed-only, not shown in citations). No-op unless enabled.
        self._apply_autokeywords(docs)
        return docs

    def _vlm_chat_url(self) -> str:
        """Normalize VLM_URL to an OpenAI ``/v1/chat/completions`` endpoint.

        The UI may store a base (``…/v1``) or a full chat URL; accept either."""
        return _openai_chat_url(os.getenv("VLM_URL", ""))

    # Default prompts for the two VLM modes: a whole rendered page vs. a single
    # image extracted from a document.
    _VLM_PAGE_PROMPT = (
        "Transcribe this document page into clean GitHub-flavored Markdown. "
        "Include ALL visible text and reproduce tables as Markdown tables. For "
        "screenshots, diagrams, charts or UI, add a concise description of what "
        "they show so the content is searchable. Write descriptions in the same "
        "language as the visible document text (use German for German pages). "
        "Ignore repeated logos and "
        "watermarks. Output only the Markdown, no preamble."
    )
    _VLM_IMAGE_PROMPT = (
        "Describe this image for search. Transcribe any text verbatim, and for "
        "screenshots, charts, diagrams or UI explain what they show and the data "
        "they contain. Write the description in the same language as the visible "
        "text (use German for German UI/documents). Do not name or comment on "
        "the language itself. Ignore logos and watermarks. "
        "Output only the description."
    )

    def _vlm_image_prompt(self) -> str:
        """Figure-caption prompt, with the output language pinned when the admin
        set one (Settings → RAG → caption language; `RAG_CAPTION_LANGUAGE`).

        The caption IS the figure's searchable text, so its language decides
        whether a figure can ever match a query. Asking the model to infer the
        language from the image does not work reliably: on a German UI
        screenshot it tends to describe in English and then *report* the
        language ("Language: German"), which leaves a German query scoring
        against an English caption — the figure then only survives retrieval by
        riding along with its anchor chunk. Naming the language outright removes
        the inference. Empty = infer (previous behaviour)."""
        lang = (os.getenv("RAG_CAPTION_LANGUAGE", "") or "").strip()
        if not lang or lang.lower() in ("auto", "detect"):
            return self._VLM_IMAGE_PROMPT
        return (
            f"Write the ENTIRE description in {lang}, whatever language appears "
            f"in the image. Do not name or comment on the language itself.\n\n"
            "Describe this image for search. Transcribe any text verbatim (keep "
            "UI labels in their original wording, but write everything around "
            f"them in {lang}), and for screenshots, charts, diagrams or UI "
            "explain what they show and the data they contain. Ignore logos and "
            "watermarks. Output only the description."
        )

    _VLM_REGION_PROMPT = (
        "This frame is from a screen-recording of an online training session. It "
        "may contain webcam/participant video tiles, sidebars or chat panels "
        "around a shared desktop/application/slide area. Return ONLY a JSON "
        "object with the bounding box of the shared screen content, excluding "
        'all webcam tiles and panels, as {"x1":..,"y1":..,"x2":..,"y2":..} with '
        "coordinates normalized to 0-1000. If the whole frame is shared screen "
        "content, return the full frame box."
    )
    _VLM_FRAME_PROMPT = (
        "This is a keyframe of the shared screen from a training video. "
        "Transcribe all visible on-screen text verbatim - window titles, menu "
        "items, button labels, form fields, code, slide text. Then add one or "
        "two sentences describing what is shown (which application, dialog or "
        "slide, and what action or state is visible). Output only the "
        "transcription and description."
    )

    def _vlm_transcribe_image(self, b64_png: str, prompt: Optional[str] = None) -> str:
        """Ask the vision model to transcribe/describe one image (Markdown).

        Reasoning is disabled (``enable_thinking=false``) so the whole budget
        goes to the transcript, not a chain-of-thought. Best-effort: returns ""
        on any error so a single bad page/image never fails the whole document.
        """
        import httpx

        url = self._vlm_chat_url()
        if not url:
            return ""
        model = os.getenv("VLM_MODEL", "").strip()
        prompt = prompt or self._VLM_PAGE_PROMPT
        payload: Dict[str, Any] = {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:image/png;base64,{b64_png}"},
                        },
                    ],
                }
            ],
            "temperature": 0.0,
            "max_tokens": int(os.getenv("PDF_VLM_MAX_TOKENS", "3000") or 3000),
            # vLLM/Qwen3: skip the reasoning pass for a transcription task.
            "chat_template_kwargs": {"enable_thinking": False},
        }
        if model:
            payload["model"] = model
        headers = {}
        if os.getenv("VLM_API_KEY"):
            headers["Authorization"] = f"Bearer {os.getenv('VLM_API_KEY')}"
        resp = httpx.post(url, json=payload, headers=headers, timeout=180)
        resp.raise_for_status()
        data = resp.json()
        return _chat_response_text(data)

    def _vlm_detect_region(self, img) -> Optional[Tuple[float, float, float, float]]:
        """Ask the vision model for the shared-desktop bounding box of a frame.

        Returns a normalized ``(x1, y1, x2, y2)`` in [0, 1], or None when the
        answer isn't a usable box (no JSON, degenerate, or under 30% of the
        frame — a "desktop" that small is a misdetection, not a screen share).
        """
        import base64
        import io
        import json

        img = _downscale_for_vlm(img)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        text = self._vlm_transcribe_image(
            base64.b64encode(buf.getvalue()).decode(), prompt=self._VLM_REGION_PROMPT
        )
        m = re.search(r"\{[^{}]*\}", text or "")
        if not m:
            return None
        try:
            data = json.loads(m.group(0))
            vals = [float(data[k]) for k in ("x1", "y1", "x2", "y2")]
        except Exception:
            return None
        x1, y1, x2, y2 = [min(1000.0, max(0.0, v)) / 1000.0 for v in vals]
        if x2 <= x1 or y2 <= y1 or (x2 - x1) * (y2 - y1) < 0.30:
            return None
        return (x1, y1, x2, y2)

    def _lane_pdf_vlm(self, path: str, meta: Dict[str, Any], stage_cb=None):
        """RagFlow-style *selective* vision for PDFs.

        Docling supplies the cheap text/table layer (no LLM). A vision model is
        applied ONLY to visually heavy pages (raster coverage, vector charts,
        wide figure images — see ``pdf_page_triage``) so text pages cost
        nothing extra and slide/screenshot pages get fully read:
          * "mostly image" docs (≥ ``PDF_VLM_DOC_RATIO`` of pages *raster
            image dominant*, e.g. a screenshot deck) → every page rendered +
            VLM-transcribed (Docling's OCR of screenshots is just noise); if
            any transcription comes back empty, Docling text is kept too so a
            failed VLM call never loses a page;
          * mixed docs → Docling text for the whole file PLUS a VLM transcription
            of only the visually heavy pages;
          * no heavy page → pure Docling text, zero VLM calls.
        ``stage_cb(done, total)`` reports progress over the rendered pages.
        Renders with pypdfium2 (a Docling dep, no system libs); degrades to
        ``_lane_docling`` on any failure so the lane never regresses.
        """
        try:
            import base64
            import io

            import pypdfium2 as pdfium
            import pypdfium2.raw as pdfium_c
        except Exception as e:
            logger.warning("pdf-vlm: pypdfium2 unavailable (%s); using Docling", e)
            return self._lane_docling(path)

        from haystack.dataclasses import Document

        def _fenv(name: str, default: float) -> float:
            try:
                return float(os.getenv(name, str(default)) or default)
            except Exception:
                return default

        page_thr = _fenv("PDF_VLM_PAGE_RATIO", 0.35)
        doc_thr = _fenv("PDF_VLM_DOC_RATIO", 0.5)

        try:
            pdf = pdfium.PdfDocument(path)
        except Exception as e:
            logger.warning("pdf-vlm: cannot open %s (%s); using Docling", path, e)
            return self._lane_docling(path)

        rendered: Dict[int, str] = {}
        n_pages = 0
        try:
            n_pages = len(pdf)
            # First pass: which pages are visually heavy? (cheap, no rendering)
            # Beyond raster-image coverage, the triage also catches vector
            # charts/diagrams (path objects) and wide chart-shaped images —
            # signals ported from opendataloader-pdf's TriageProcessor.
            # Only raster-dominant pages count toward the doc-level "mostly
            # image" ratio: the vector/wide rules select pages for an *extra*
            # vision pass, but must never demote a text document to VLM-only
            # (that dropped the whole text lane for table/screenshot docs).
            from src.pdf_page_triage import is_image_dominant, is_visually_heavy, page_signals

            heavy: List[int] = []
            dominant = 0
            for i in range(n_pages):
                sig = page_signals(pdf[i], pdfium_c)
                if is_visually_heavy(sig, page_thr):
                    heavy.append(i)
                if is_image_dominant(sig, page_thr):
                    dominant += 1

            mostly_image = n_pages > 0 and (dominant / n_pages) >= doc_thr
            to_render = list(range(n_pages)) if mostly_image else heavy

            # Second pass: render the chosen pages serially (pypdfium2 isn't
            # thread-safe), capped to ~1500px on the long side.
            for i in to_render:
                page = pdf[i]
                w, h = page.get_size()
                scale = min(1500.0 / max(w, h), 3.0) if max(w, h) else 2.0
                bitmap = page.render(scale=max(scale, 1.0))
                buf = io.BytesIO()
                bitmap.to_pil().convert("RGB").save(buf, format="PNG")
                rendered[i] = base64.b64encode(buf.getvalue()).decode()
        finally:
            try:
                pdf.close()
            except Exception:
                pass

        idxs = list(rendered.keys())
        on_done = (lambda c: stage_cb(c, len(idxs))) if (stage_cb and idxs) else None
        # Fan the network-bound VLM calls out concurrently.
        texts = _concurrent_map(
            self._vlm_transcribe_image,
            [rendered[i] for i in idxs],
            _vlm_mm_concurrency(),
            on_done=on_done,
        )
        vlm_docs = [
            Document(
                content=t,
                meta={"modality": "pdf_page", "page": idxs[k] + 1, "page_count": n_pages},
            )
            for k, t in enumerate(texts)
            if t
        ]

        if mostly_image and n_pages > 0:
            # Whole-doc vision (screenshot deck): VLM replaces Docling's OCR noise.
            # But a failed/empty transcription must not silently lose a page —
            # if any page came back empty, recover the text lane via Docling.
            if len(vlm_docs) < len(idxs):
                logger.warning(
                    "pdf-vlm: %d/%d page transcription(s) empty for %s; keeping Docling text",
                    len(idxs) - len(vlm_docs),
                    len(idxs),
                    os.path.basename(path),
                )
                docs = list(self._lane_docling(path)) + vlm_docs
            else:
                # The whole file in reading order: a chapter continues across
                # transcribed pages, as it does in a Docling parse.
                for doc in vlm_docs:
                    doc.meta["continues_section"] = True
                docs = list(vlm_docs)
        else:
            # Mixed/text doc: cheap Docling text + vision only on the image pages.
            docs = list(self._lane_docling(path)) + vlm_docs

        if not docs:
            logger.warning("pdf-vlm: nothing extracted for %s; using Docling", path)
            return self._lane_docling(path)
        logger.info(
            "pdf-vlm: %s/%s page(s) sent to vision for %s",
            len(idxs),
            n_pages,
            os.path.basename(path),
        )
        # Figure lane: additionally crop each embedded figure to a servable asset
        # so the model can *show* it inline (not just describe it). Additive and
        # best-effort — a failure here never loses the text/page transcription.
        try:
            docs.extend(self._extract_pdf_figures(path, meta, stage_cb=stage_cb))
        except Exception as e:
            logger.warning("pdf-figures: extraction failed for %s: %s", path, e)
        return docs

    # Figures small enough to be icons/bullets/rule-lines aren't worth showing.
    _FIG_MIN_PX = 96

    def _figures_dir(self) -> str:
        """Directory for extracted figure crops, under the managed uploads root
        so the existing path-confined ``/api/personal/rag-asset`` can serve them.
        """
        from core.constants import BASE_DIR

        d = os.path.join(BASE_DIR, "data", "personal_uploads", "_pdf_figures")
        os.makedirs(d, exist_ok=True)
        return d

    def _video_frames_dir(self) -> str:
        """Directory for video keyframe crops; same confinement as figures."""
        from core.constants import BASE_DIR

        d = os.path.join(BASE_DIR, "data", "personal_uploads", "_video_frames")
        os.makedirs(d, exist_ok=True)
        return d

    def _get_fig_converter(self):
        """Docling converter configured to materialize figure images (the default
        converter does not), cached so its ML models load once across files."""
        if self._fig_converter is not None:
            return self._fig_converter
        from docling.datamodel.base_models import InputFormat
        from docling.document_converter import DocumentConverter, PdfFormatOption

        # ~144 dpi crops (crisp enough to read a diagram). Figure extraction only
        # reads layout-detected pictures (``doc.pictures``), so OCR and table
        # structure are pure waste here — turning them off avoids a second full
        # CPU-OCR pass over the whole PDF without changing which figures we crop
        # (picture detection is layout-based, independent of OCR).
        opts = _docling_pdf_options(
            images_scale=2.0,
            generate_picture_images=True,
            do_ocr=False,
            do_table_structure=False,
        )
        self._fig_converter = DocumentConverter(
            format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)}
        )
        return self._fig_converter

    def _extract_pdf_figures(self, path: str, meta: Dict[str, Any], stage_cb=None):
        """Extract each embedded figure from a PDF as its own retrievable asset.

        Path A (Docling figure-level): Docling detects the pictures and crops
        each one for us (``PictureItem.get_image``), so we avoid hand-mapping
        bounding boxes onto a raster. Each crop is saved under the uploads root,
        VLM-captioned (the caption is the searchable text), and returned as a
        ``modality='figure'`` Document carrying an ``image_url`` — which
        ``_citation_media`` surfaces so the model can embed it inline. De-dupes by
        pixel hash so a logo repeated on every page is stored once. Best-effort:
        any failure yields no figures rather than breaking the page transcription.
        """
        import base64
        import hashlib
        import io
        from urllib.parse import quote

        from haystack.dataclasses import Document

        try:
            doc = self._get_fig_converter().convert(path).document
        except Exception as e:
            logger.warning("pdf-figures: docling convert failed for %s: %s", path, e)
            return []

        pictures = list(getattr(doc, "pictures", None) or [])
        if not pictures:
            return []

        figdir = self._figures_dir()
        stem = re.sub(r"[^A-Za-z0-9_.-]", "_", Path(path).stem)[:60]
        crops: List[Dict[str, Any]] = []
        seen: Set[str] = set()
        for pic in pictures:
            try:
                img = pic.get_image(doc)
            except Exception:
                img = None
            if img is None or img.width < self._FIG_MIN_PX or img.height < self._FIG_MIN_PX:
                continue
            buf = io.BytesIO()
            img.convert("RGB").save(buf, format="PNG")
            raw = buf.getvalue()
            digest = hashlib.sha1(raw).hexdigest()[:16]
            if digest in seen:
                continue
            seen.add(digest)
            page = None
            try:
                if pic.prov:
                    page = pic.prov[0].page_no
            except Exception:
                page = None
            asset_path = os.path.join(figdir, f"{stem}-{digest}.png")
            try:
                if not os.path.exists(asset_path):
                    with open(asset_path, "wb") as fh:
                        fh.write(raw)
            except OSError as e:
                logger.warning("pdf-figures: cannot write %s: %s", asset_path, e)
                continue
            docling_caption = ""
            try:
                docling_caption = (pic.caption_text(doc) or "").strip()
            except Exception:
                docling_caption = ""
            crops.append(
                {
                    "b64": base64.b64encode(raw).decode(),
                    "asset_path": asset_path,
                    "page": page,
                    "docling_caption": docling_caption,
                }
            )

        if not crops:
            return []

        # Caption each crop with the vision model (concurrent, like the page lane).
        total = len(crops)
        on_done = (lambda c: stage_cb(c, total)) if stage_cb else None
        captions = _concurrent_map(
            lambda b64: self._vlm_transcribe_image(b64, prompt=self._vlm_image_prompt()),
            [c["b64"] for c in crops],
            _vlm_mm_concurrency(),
            on_done=on_done,
        )

        out: List[Any] = []
        fname = os.path.basename(path)
        for i, c in enumerate(crops):
            vlm_caption = (captions[i] or "").strip()
            docling_caption = (c["docling_caption"] or "").strip()
            caption = vlm_caption or docling_caption
            caption_source = "vlm" if vlm_caption else ("docling" if docling_caption else "locator")
            page_txt = f" (page {c['page']})" if c["page"] else ""
            # The Document's content is what the retriever matches on, so fall
            # back to a minimal locator when neither VLM nor Docling gave text.
            content = caption or f"Figure from {fname}{page_txt}"
            image_url = "/api/personal/rag-asset?source=" + quote(c["asset_path"], safe="")
            out.append(
                Document(
                    content=content,
                    meta={
                        "modality": "figure",
                        "page": c["page"],
                        "image_url": image_url,
                        "image_caption": caption or content,
                        "caption_source": caption_source,
                    },
                )
            )
        logger.info("pdf-figures: %s figure(s) extracted from %s", len(out), fname)
        return out

    def _office_archive_images(self, path: str):
        """Yield ``(member_name, png_base64)`` for embedded archive images.

        Handles OOXML's ``*/media/`` and OpenDocument's ``Pictures/`` layout.
        Images are de-duplicated and normalized to PNG for the VLM.
        """
        import base64
        import hashlib
        import io
        import zipfile

        seen: Set[str] = set()
        try:
            from PIL import Image

            with zipfile.ZipFile(path) as z:
                for name in z.namelist():
                    low = name.lower()
                    is_image_member = "/media/" in low or low.startswith("pictures/")
                    if not is_image_member or not low.endswith(_OOXML_IMG_EXTS):
                        continue
                    data = z.read(name)
                    h = hashlib.sha256(data).hexdigest()
                    if h in seen:
                        continue
                    seen.add(h)
                    try:
                        im = Image.open(io.BytesIO(data))
                        im.load()
                    except Exception:
                        continue
                    if im.width * im.height < 100 * 100:  # icons/bullets — skip
                        continue
                    buf = io.BytesIO()
                    im.convert("RGB").save(buf, format="PNG")
                    yield name, base64.b64encode(buf.getvalue()).decode()
        except Exception as e:
            logger.warning("office image scan failed for %s: %s", path, e)

    def _lane_office_vlm(self, path: str, meta: Dict[str, Any], stage_cb=None):
        """Image-bearing Office/OpenDocument files → text plus renderable figures.

        Office files have no stable page raster like a PDF, so each embedded image
        is normalized to PNG, persisted, captioned, and indexed as a document-level
        figure. ``stage_cb(done, total)`` reports per-image progress.
        """
        import base64
        import hashlib
        from urllib.parse import quote

        from haystack.dataclasses import Document

        ext = Path(path).suffix.lower()
        docs = list(
            self._lane_opendocument(path) if ext in _OPENDOCUMENT_EXTS else self._lane_docling(path)
        )
        images = list(self._office_archive_images(path))
        total = len(images)
        on_done = (lambda c: stage_cb(c, total)) if stage_cb else None
        caps = _concurrent_map(
            lambda b64: self._vlm_transcribe_image(b64, prompt=self._vlm_image_prompt()),
            [b64 for _name, b64 in images],
            _vlm_mm_concurrency(),
            on_done=on_done,
        )
        figdir = self._figures_dir()
        stem = re.sub(r"[^A-Za-z0-9_.-]", "_", Path(path).stem)[:60]
        saved = 0
        for (name, b64), raw_caption in zip(images, caps):
            try:
                raw = base64.b64decode(b64)
                digest = hashlib.sha1(raw).hexdigest()[:16]
                asset_path = os.path.join(figdir, f"{stem}-{digest}.png")
                if not os.path.exists(asset_path):
                    with open(asset_path, "wb") as fh:
                        fh.write(raw)
            except (OSError, ValueError) as e:
                logger.warning("office-vlm: cannot persist %s from %s: %s", name, path, e)
                continue
            caption = (raw_caption or "").strip()
            content = caption or f"Embedded image {name} from {os.path.basename(path)}"
            docs.append(
                Document(
                    content=content,
                    meta={
                        "modality": "figure",
                        "document_figure": True,
                        "image": name,
                        "image_url": "/api/personal/rag-asset?source=" + quote(asset_path, safe=""),
                        "image_caption": caption or content,
                        "caption_source": "vlm" if caption else "locator",
                    },
                )
            )
            saved += 1
        logger.info(
            "office-vlm: %s + %s/%s embedded image(s) for %s",
            "docling text",
            saved,
            total,
            os.path.basename(path),
        )
        return docs

    def _lane_opendocument(self, path: str):
        """OpenDocument text/spreadsheet/presentation → structured text chunks.

        ODT/ODS/ODP are ZIP containers with their body in ``content.xml``. This
        stdlib path avoids requiring LibreOffice on the ingest worker while
        preserving paragraph, heading, table-cell, and slide-text boundaries.
        """
        import xml.etree.ElementTree as ET
        import zipfile

        with zipfile.ZipFile(path) as archive:
            xml = archive.read("content.xml")
        root = ET.fromstring(xml)

        def _local(tag: str) -> str:
            return tag.rsplit("}", 1)[-1]

        def _text(node) -> str:
            pieces = [node.text or ""]
            for child in node:
                local = _local(child.tag)
                if local == "s":
                    count = next(
                        (int(v) for k, v in child.attrib.items() if _local(k) == "c"),
                        1,
                    )
                    pieces.append(" " * max(1, count))
                elif local == "tab":
                    pieces.append("\t")
                elif local == "line-break":
                    pieces.append("\n")
                else:
                    pieces.append(_text(child))
                pieces.append(child.tail or "")
            return "".join(pieces)

        def _table_rows(table) -> List[List[str]]:
            rows = []
            for row in table.iter():
                if _local(row.tag) != "table-row":
                    continue
                cells = [
                    " ".join(_blocks(cell))
                    for cell in row
                    if _local(cell.tag) in {"table-cell", "covered-table-cell"}
                ]
                if any(cells):
                    rows.append(cells)
            return rows

        def _blocks(parent) -> List[str]:
            from src.rag_tables import rows_markdown

            blocks: List[str] = []
            for node in parent:
                local = _local(node.tag)
                if local == "table":
                    table = rows_markdown(_table_rows(node)).strip()
                    if table:
                        blocks.append(table)
                    continue
                if local not in {"h", "p"}:
                    blocks.extend(_blocks(node))
                    continue
                value = re.sub(r"[ \t]+", " ", _text(node)).strip()
                if not value:
                    continue
                if local == "h":
                    level = next(
                        (int(v) for k, v in node.attrib.items() if _local(k) == "outline-level"),
                        1,
                    )
                    value = f"{'#' * max(1, min(level, 6))} {value}"
                blocks.append(value)
            return blocks

        ext = Path(path).suffix.lower()
        drawing_ns = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
        table_ns = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
        if ext == ".odp":
            units = [
                (node, "slide", i) for i, node in enumerate(root.iter(f"{{{drawing_ns}}}page"), 1)
            ]
        elif ext == ".ods":
            units = [
                (node, "sheet", i) for i, node in enumerate(root.iter(f"{{{table_ns}}}table"), 1)
            ]
        else:
            units = [(root, "", 0)]

        docs = []
        for node, unit_key, unit_no in units:
            if ext == ".ods":
                from src.rag_tables import rows_markdown

                unit_docs = self._documents_from_text(rows_markdown(_table_rows(node)))
            else:
                unit_docs = self._documents_from_text("\n\n".join(_blocks(node)))
            if unit_key:
                for d in unit_docs:
                    d.meta[unit_key] = unit_no
                    if unit_key == "slide":
                        d.meta["page"] = unit_no
            docs.extend(unit_docs)
        return docs

    def _lane_docling(self, path: str):
        """Rich docs/images → lossless structure; ``split_documents`` chunks it."""
        from haystack_integrations.components.converters.docling import DoclingConverter

        from src.rag_structure import docling_documents

        if self._docling is None:
            # Select an explicit export mode: integration defaults have changed
            # from chunks to Markdown. JSON retains heading levels and page refs.
            if _docling_threads() is None:
                self._docling = DoclingConverter(export_type="json")
            else:
                try:
                    from docling.datamodel.base_models import InputFormat
                    from docling.document_converter import DocumentConverter, PdfFormatOption

                    converter = DocumentConverter(
                        format_options={
                            InputFormat.PDF: PdfFormatOption(
                                pipeline_options=_docling_pdf_options()
                            )
                        }
                    )
                    self._docling = DoclingConverter(converter=converter, export_type="json")
                except Exception as e:
                    logger.warning("docling: thread-tuned converter unavailable (%s); default", e)
                    self._docling = DoclingConverter(export_type="json")
        extracted = self._docling.run(sources=[path]).get("documents", []) or []
        return [part for document in extracted for part in docling_documents(document.content)]

    def _lane_xls(self, path: str):
        """Legacy Excel needs xlrd, not the plain-text fallback."""
        import pandas as pd
        from haystack import Document

        from src.rag_tables import rows_markdown

        return [
            Document(
                content=rows_markdown([list(frame.columns), *frame.fillna("").values.tolist()]),
                meta={"sheet": name, "block_type": "table"},
            )
            for name, frame in pd.read_excel(path, sheet_name=None).items()
        ]

    def _lane_code(self, path: str, language: str):
        """Source code → tree-sitter AST chunks, one per function/class/etc.,
        tagged with ``language``/``symbol``/``imports``. Falls back to the length
        splitter when tree-sitter (or the grammar) is missing or the file has no
        top-level definitions, so enabling the lane never breaks code ingest."""
        from haystack.dataclasses import Document

        source = Path(path).read_text(encoding="utf-8", errors="replace")
        if not source.strip():
            return []
        chunks = _code_chunks(source, language)
        if not chunks:  # None (no tree-sitter) or [] (no defs) → degrade safely
            return self._lane_text(path)
        imports = _extract_imports(source)
        return [
            Document(
                content=text, meta={"language": language, "symbol": symbol, "imports": imports}
            )
            for text, symbol in chunks
        ]

    def _lane_text(self, path: str):
        """Read source text; final splitting happens once in the shared pipeline."""
        text = Path(path).read_text(encoding="utf-8", errors="replace")
        docs = self._documents_from_text(text)
        if Path(path).suffix.lower() not in {".md", ".markdown", ".txt"}:
            for doc in docs:
                doc.meta["literal_text"] = True
        return docs

    def _documents_from_text(self, text: str):
        """Wrap extracted text without destroying its structural boundaries."""
        from haystack.dataclasses import Document

        if not text.strip():
            return []
        return [Document(content=text)]

    def _split_extracted_documents(self, docs):
        """The one chunker for every lane, preserving metadata and figure assets."""
        from src.rag_structure import DEFAULT_CHUNK_MAX_CHARS, split_documents

        limit = max(
            1000,
            min(
                20000,
                self._conf_int("chunk_max_chars", "RAG_MAX_CHUNK_CHARS", DEFAULT_CHUNK_MAX_CHARS),
            ),
        )
        overlap = max(
            0, min(limit - 1, self._conf_int("chunk_overlap_chars", "RAG_CHUNK_OVERLAP_CHARS", 200))
        )
        return split_documents(docs, limit, overlap)

    def _extract_audio_segments(self, path: str):
        """Demux + normalize audio to 16 kHz mono WAV via ffmpeg, split into
        ``VIDEO_ASR_CHUNK_SEC`` pieces. Returns ``(segments, tmpdir)`` where
        segments is ``[(wav_path, start_sec), …]``, or ``None`` if ffmpeg is
        unavailable (caller then sends the raw file).

        This is what makes *video* work: the vLLM ``/v1/audio/transcriptions``
        endpoint rejects a video container ("Invalid or unsupported audio file"),
        and the ASR model's small context (max_model_len 4096) can't take a long
        recording in one go — so we strip the video track and segment the audio.
        """
        import shutil

        if not shutil.which("ffmpeg"):
            return None
        import glob
        import subprocess
        import tempfile

        try:
            chunk = int(os.getenv("VIDEO_ASR_CHUNK_SEC", "120") or 120)
        except Exception:
            chunk = 120
        tmpdir = tempfile.mkdtemp(prefix="talos_asr_")
        cmd = [
            "ffmpeg",
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            "-i",
            path,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
        ]
        if chunk > 0:
            cmd += [
                "-f",
                "segment",
                "-segment_time",
                str(chunk),
                os.path.join(tmpdir, "seg_%05d.wav"),
            ]
        else:
            cmd += [os.path.join(tmpdir, "seg_00000.wav")]
        subprocess.run(
            cmd, check=True, timeout=float(os.getenv("VIDEO_ASR_FFMPEG_TIMEOUT", "1800"))
        )
        files = sorted(glob.glob(os.path.join(tmpdir, "seg_*.wav")))
        return [(f, i * chunk) for i, f in enumerate(files)], tmpdir

    def _transcribe_audio_file(self, wav_path: str, language: str) -> Dict[str, Any]:
        """POST one audio file to the ASR endpoint. Uses ``response_format=json``
        (vLLM Qwen3-ASR rejects ``verbose_json``) and surfaces the response body
        on error so the queue shows the real reason, not a bare status code."""
        import httpx

        from src.speech_model import auth_headers, base_url, speech_model

        url = os.getenv("VIDEO_ASR_URL", "").strip()
        timeout = float(os.getenv("VIDEO_ASR_TIMEOUT", "1800"))
        prompt = os.getenv("VIDEO_ASR_PROMPT", "").strip()
        with open(wav_path, "rb") as fh:
            if "/v1/audio/transcriptions" in url:
                data = {
                    "model": speech_model(url),
                    "response_format": "json",
                }
                # A real language code pins recognition; "auto"/empty omits the
                # field so the model auto-detects — better for code-switched
                # audio (German talk peppered with English terms), where forcing
                # one language mistranscribes the foreign words. (vLLM rejects an
                # empty language string, so we must drop the key entirely.)
                code = _asr_language_code(language)
                if code and code not in ("auto", "detect"):
                    data["language"] = code
                # Optional context to bias domain vocabulary / proper nouns.
                if prompt:
                    data["prompt"] = prompt
            else:
                data = {"language": language}
                if prompt:
                    data["prompt"] = prompt
            resp = httpx.post(
                url,
                files={"file": (os.path.basename(wav_path), fh)},
                data=data,
                headers=auth_headers(base_url(url)),
                timeout=timeout,
            )
        if resp.status_code >= 400:
            raise RuntimeError(f"ASR endpoint {resp.status_code}: {resp.text[:300]}")
        return resp.json()

    def _asr_correct(self, text: str, glossary: str = "") -> str:
        """LLM cleanup of one transcript chunk: fix ASR errors and restore English
        technical terms/proper nouns to correct spelling, without translating or
        changing content. Best-effort — returns the original text on any error so
        ingest never blocks on it. No-op unless the cleanup lane is active."""
        url = _openai_chat_url(os.getenv("RAG_LLM_URL", ""))
        if not url or not text.strip():
            return text
        try:
            import httpx

            sys_prompt = (
                "You are a transcript editor. The input is an automatic speech transcript "
                "(mainly German) that also contains English technical terms, product names "
                "and acronyms which the recognizer often mis-spells phonetically in German. "
                "Fix obvious transcription errors and restore those English terms to their "
                "correct English spelling. Do NOT translate — keep German text in German and "
                "English terms in English. Do not add, remove, summarize or reorder anything. "
                "Output ONLY the corrected transcript text."
            )
            user = (
                f"Known terms (spell these exactly when they occur): {glossary}\n\n"
                if glossary.strip()
                else ""
            ) + f"Transcript:\n{text}"
            payload: Dict[str, Any] = {
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user},
                ],
                "temperature": 0.0,
                "max_tokens": min(12000, len(text) // 2 + 1000),
                "chat_template_kwargs": {"enable_thinking": False},
            }
            model = os.getenv("RAG_LLM_MODEL", "").strip()
            if model:
                payload["model"] = model
            headers = {}
            if os.getenv("RAG_LLM_API_KEY"):
                headers["Authorization"] = f"Bearer {os.getenv('RAG_LLM_API_KEY')}"
            resp = httpx.post(url, json=payload, headers=headers, timeout=120)
            resp.raise_for_status()
            out = _chat_response_text(resp.json())
            return out or text
        except Exception as e:
            logger.warning("asr correction failed: %s", e)
            return text

    def _extract_video_keyframes(self, path: str, meta: Dict[str, Any], stage_cb=None):
        """Screen keyframes → one ``modality='figure'`` Document per frame.

        Opt-in second pass of the AV lane (see ``_keyframes_active``): samples
        the video, crops every frame to the VLM-detected shared-desktop region
        (webcam tiles are cut away before anything reaches disk), captions the
        kept keyframes with the vision model and stores each crop as a servable
        asset — the same shape as the PDF figure lane, so companion attachment
        and inline embedding in chat work unchanged. Timestamps ride in
        ``start``/``end`` and in the caption. Best-effort: returns [].
        """
        if os.path.splitext(path)[1].lower() not in _VIDEO_EXTS:
            return []  # plain audio has no frames

        import base64
        import hashlib
        import io
        from urllib.parse import quote

        from src.video_frames import extract_keyframes

        def _cb(stage: str, done: int, total: int) -> None:
            if not stage_cb:
                return
            try:
                stage_cb(done, total, stage=stage)
            except TypeError:
                stage_cb(done, total)

        try:
            interval = int(os.getenv("VIDEO_FRAMES_INTERVAL_SEC", "8") or 8)
        except Exception:
            interval = 8
        try:
            max_frames = int(os.getenv("VIDEO_FRAMES_MAX", "300") or 300)
        except Exception:
            max_frames = 300

        try:
            frames = extract_keyframes(
                path,
                detect_region=self._vlm_detect_region,
                interval_sec=interval,
                max_frames=max_frames,
                progress=_cb,
            )
        except Exception as e:
            logger.warning("video-frames: extraction failed for %s: %s", path, e)
            return []
        if not frames:
            return []

        figdir = self._video_frames_dir()
        stem = re.sub(r"[^A-Za-z0-9_.-]", "_", Path(path).stem)[:60]
        seen: Set[str] = set()
        items: List[Dict[str, Any]] = []
        for ts, img in frames:
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            raw = buf.getvalue()
            digest = hashlib.sha1(raw).hexdigest()[:16]
            if digest in seen:
                continue
            seen.add(digest)
            asset_path = os.path.join(figdir, f"{stem}-{digest}.png")
            try:
                if not os.path.exists(asset_path):
                    with open(asset_path, "wb") as fh:
                        fh.write(raw)
            except OSError as e:
                logger.warning("video-frames: cannot write %s: %s", asset_path, e)
                continue
            small = _downscale_for_vlm(img)
            vbuf = io.BytesIO()
            small.save(vbuf, format="PNG")
            items.append(
                {
                    "b64": base64.b64encode(vbuf.getvalue()).decode(),
                    "asset_path": asset_path,
                    "ts": float(ts),
                }
            )
        if not items:
            return []

        # Serialized by default: the VLM shares one GPU budget with the chat
        # LLM, and parallel multimodal requests have OOM-killed it in the wild.
        try:
            conc = int(os.getenv("VIDEO_FRAMES_VLM_CONCURRENCY", "1") or 1)
        except Exception:
            conc = 1
        total = len(items)
        captions = _concurrent_map(
            lambda b64: self._vlm_transcribe_image(b64, prompt=self._VLM_FRAME_PROMPT),
            [c["b64"] for c in items],
            max(1, conc),
            on_done=lambda c: _cb("frames_vlm", c, total),
        )

        from haystack.dataclasses import Document

        base = meta.get("video_url") or meta.get("url")
        fname = os.path.basename(path)
        out: List[Any] = []
        for i, c in enumerate(items):
            ts = c["ts"]
            mm, ss = int(ts // 60), int(ts % 60)
            caption = (captions[i] or "").strip()
            content = caption or f"Screen at {mm}:{ss:02d} in {fname}"
            kf_meta: Dict[str, Any] = {
                "modality": "figure",
                "figure_kind": "keyframe",
                "start": ts,
                "end": ts + interval,
                "image_url": "/api/personal/rag-asset?source=" + quote(c["asset_path"], safe=""),
                "image_caption": f"[at {mm}:{ss:02d}] " + (caption or content),
            }
            if base:
                sep = "&" if "?" in str(base) else "#"
                kf_meta["deeplink"] = f"{base}{sep}t={int(ts)}"
            out.append(Document(content=content, meta=kf_meta))
        logger.info("video-frames: %s keyframe(s) for %s", len(out), fname)
        return out

    def _lane_av(self, path: str, meta: Dict[str, Any], stage_cb=None):
        """Audio/video → ASR transcript, one Document per timed segment.

        Opt-in: when the ASR lane is disabled (the default), this raises a clear
        message so the queue shows *why* the file was skipped. Video is demuxed
        and long audio is chunked (see ``_extract_audio_segments``); chunks are
        transcribed concurrently and their timestamps offset by the chunk start.
        ``stage_cb(done, total)`` reports per-chunk progress.
        """
        if not _asr_active():
            raise RuntimeError(
                "ASR is disabled — enable Video / ASR in Advanced settings (and run the "
                "video-asr service) to index audio/video files"
            )
        from haystack.dataclasses import Document

        language = os.getenv("VIDEO_ASR_LANGUAGE", "German")
        extracted = self._extract_audio_segments(path)
        tmpdir = None
        if extracted is None:
            # No ffmpeg: send the raw file as a single segment. Works for plain
            # audio; a video container will surface the endpoint's own error.
            segments: List[Tuple[str, int]] = [(path, 0)]
        else:
            segments, tmpdir = extracted
        if not segments:
            raise RuntimeError("ffmpeg produced no audio (no audio track?)")

        try:
            total = len(segments)
            try:
                conc = int(os.getenv("VIDEO_ASR_CONCURRENCY", "2") or 2)
            except Exception:
                conc = 2

            def _asr_done(c: int) -> None:
                try:
                    stage_cb(c, total, stage="asr")
                except TypeError:
                    stage_cb(c, total)

            on_done = _asr_done if stage_cb else None
            results = _concurrent_map(
                lambda item: (item[1], self._transcribe_audio_file(item[0], language)),
                segments,
                max(1, conc),
                on_done=on_done,
            )
        finally:
            if tmpdir:
                import shutil

                shutil.rmtree(tmpdir, ignore_errors=True)

        # Flatten ASR output to timed (start, end, text) entries.
        entries: List[Tuple[float, float, str]] = []
        for res in results:
            if not res:
                continue
            start_off, payload = res
            for seg in _asr_segments(payload):
                text = (seg.get("text") or "").strip()
                if not text:
                    continue
                entries.append(
                    (
                        float(seg.get("start") or 0) + start_off,
                        float(seg.get("end") or 0) + start_off,
                        text,
                    )
                )

        # Optional LLM cleanup: fix ASR errors and restore English terms. One LLM
        # call per entry, fanned out concurrently. No-op unless the lane is on.
        if _asr_correct_active() and entries:
            glossary = os.getenv("VIDEO_ASR_PROMPT", "")
            fixed = _concurrent_map(
                lambda e: self._asr_correct(e[2], glossary), entries, _vlm_concurrency()
            )
            entries = [(s, en, (fx or t)) for (s, en, t), fx in zip(entries, fixed)]

        # A UI upload has no external video_url, so there's nothing to deep-link
        # to — the timestamps are still stored as metadata ("from minute X").
        base = meta.get("video_url") or meta.get("url")
        docs = []
        for start, end, text in entries:
            seg_meta: Dict[str, Any] = {"modality": "video", "start": start, "end": end}
            if base:
                sep = "&" if "?" in str(base) else "#"
                seg_meta["deeplink"] = f"{base}{sep}t={int(start)}"
            docs.append(Document(content=text, meta=seg_meta))
        if not docs:
            raise RuntimeError("ASR returned no transcript text")

        # Keyframe lane: what was *shown* while each segment was spoken. The
        # captions are fused into the transcript chunks (so text retrieval hits
        # on-screen-only content) and the frames ride along as figure chunks.
        # Best-effort — a keyframe failure never breaks the ASR ingest.
        if _keyframes_active():
            try:
                kf_docs = self._extract_video_keyframes(path, meta, stage_cb=stage_cb)
                for seg in docs:
                    caps = [
                        (k.meta.get("image_caption") or "")[:200]
                        for k in kf_docs
                        if seg.meta["start"] <= k.meta["start"] < seg.meta["end"]
                    ][:2]
                    caps = [c for c in caps if c]
                    if caps:
                        seg.content = (seg.content or "") + "\nOn screen: " + "; ".join(caps)
                docs.extend(kf_docs)
            except Exception as e:
                logger.warning("video-frames: keyframe lane failed for %s: %s", path, e)
        logger.info(
            "asr: %s segment(s) → %s doc(s) for %s",
            len(segments),
            len(docs),
            os.path.basename(path),
        )
        return docs

    # ------------------------------------------------------------------
    # Pixel image lane (Phase 5) — opt-in true-multimodal embedding
    # ------------------------------------------------------------------
    #
    # Images already get a *text* representation via Docling OCR (the main
    # collection). When the pixel lane is enabled we ADDITIONALLY embed the
    # image's pixels with a VL embedding model and write that vector to a
    # separate ``talos_rag_visual`` collection. Search then fans out to both and
    # lets the cross-encoder reranker merge them. Everything here is gated behind
    # ``_image_active()`` and uses the raw qdrant-client (Haystack's store only
    # models the fixed text dense+sparse vectors).

    def _visual_qdrant(self):
        if self._visual_client is None:
            from qdrant_client import QdrantClient

            api_key = os.getenv("QDRANT_API_KEY") or None
            self._visual_client = QdrantClient(
                url=os.getenv("QDRANT_URL", "").strip(), api_key=api_key
            )
        return self._visual_client

    def _vl_embed(self, value: Any) -> List[float]:
        """Embed text OR an image (data URL) with the VL model — they share one
        vector space, which is the whole point of pixel embedding.

        Request shape verified against vLLM 0.23.1 + Qwen3-VL-Embedding-8B
        (2026-07-15): a data URL passed as plain ``input`` gets TOKENIZED AS
        TEXT — the base64 characters are embedded, yielding a garbage vector
        (cos ≈ 0.16 to the true image vector) and >8k-token errors for
        real-size images. True image embedding goes through the chat-style
        ``messages`` extension of ``/v1/embeddings``; the response shape is the
        same for both forms.
        """
        import httpx

        url = self._conf("image_embed_url", "IMAGE_EMBED_URL")
        model = self._conf("image_embed_model", "IMAGE_EMBED_MODEL")
        if isinstance(value, str) and value.startswith("data:"):
            payload: Dict[str, Any] = {
                "messages": [
                    {
                        "role": "user",
                        "content": [{"type": "image_url", "image_url": {"url": value}}],
                    }
                ]
            }
        else:
            payload = {"input": value}
        if model:
            payload["model"] = model
        headers = {}
        if os.getenv("IMAGE_EMBED_API_KEY"):
            headers["Authorization"] = f"Bearer {os.getenv('IMAGE_EMBED_API_KEY')}"
        resp = httpx.post(url, json=payload, headers=headers, timeout=60)
        resp.raise_for_status()
        data = resp.json()
        item = (data.get("data") or [{}])[0]
        emb = item.get("embedding") if isinstance(item, dict) else None
        if not emb:
            raise RuntimeError("image embedding endpoint returned no vector")
        return emb

    def _embed_image(self, path: str) -> List[float]:
        import base64
        import mimetypes

        mime = mimetypes.guess_type(path)[0] or "image/png"
        with open(path, "rb") as fh:
            b64 = base64.b64encode(fh.read()).decode()
        return self._vl_embed(f"data:{mime};base64,{b64}")

    # In-memory text-vector cache for the pixel gate: chunk/query texts repeat
    # across turns, and one text embed costs ~0.3s on a small GPU box.
    _PIXEL_TEXT_VECS: Dict[str, List[float]] = {}
    _PIXEL_TEXT_VECS_MAX = 256
    # Downscale ceiling before embedding: the embed server's context is 8192
    # tokens, and full-res page crops exceed it; 1024px also matches the
    # serial-ingest OOM guidance for the multimodal endpoints.
    _PIXEL_EMBED_MAX_EDGE = 1024

    def _pixel_vec_for_image(self, image_path: str) -> Optional[List[float]]:
        """Pixel vector for one image file, with a JSON sidecar cache next to
        the crop (``<path>.vec.json``) so each figure is embedded exactly once
        across restarts. Crops are immutable, so the sidecar never goes stale;
        it is keyed to the embed model and recomputed if that changes."""
        import base64
        import io
        import json as _json

        model = self._conf("image_embed_model", "IMAGE_EMBED_MODEL")
        sidecar = image_path + ".vec.json"
        try:
            with open(sidecar, "r", encoding="utf-8") as fh:
                data = _json.load(fh)
            if data.get("model") == model and data.get("vec"):
                return data["vec"]
        except Exception:
            pass
        try:
            from PIL import Image

            with Image.open(image_path) as im:
                im.thumbnail((self._PIXEL_EMBED_MAX_EDGE, self._PIXEL_EMBED_MAX_EDGE))
                buf = io.BytesIO()
                im.convert("RGB").save(buf, format="JPEG", quality=85)
            vec = self._vl_embed(
                f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode()}"
            )
        except Exception as e:
            logger.warning("pixel gate: image embed failed for %s: %s", image_path, e)
            return None
        try:
            with open(sidecar, "w", encoding="utf-8") as fh:
                _json.dump({"model": model, "vec": vec}, fh)
        except Exception:
            pass  # cache miss next time — never a functional failure
        return vec

    def pixel_relevance(self, text: str, image_path: str) -> Optional[float]:
        """Cosine between a text and an image in the shared VL embedding space.

        The retrieval-time relevance gate for figures: scored BEFORE injection
        so the chat model only sees figures that visually match the text they
        ride along with. The final answer guard independently verifies that an
        injected document figure's anchor or synthetic caption was actually
        reflected in the generated prose.
        Returns None when the VL embed endpoint is unconfigured or either
        embed fails; callers must treat None as "cannot tell" (fail-open)."""
        if not self._conf("image_embed_url", "IMAGE_EMBED_URL"):
            return None
        text = (text or "").strip()[:1500]
        if not text:
            return None
        vec_img = self._pixel_vec_for_image(image_path)
        if not vec_img:
            return None
        import hashlib

        thash = hashlib.md5(text.encode("utf-8", "ignore")).hexdigest()
        vec_txt = self._PIXEL_TEXT_VECS.get(thash)
        if vec_txt is None:
            try:
                vec_txt = self._vl_embed(text)
            except Exception as e:
                logger.warning("pixel gate: text embed failed: %s", e)
                return None
            if len(self._PIXEL_TEXT_VECS) >= self._PIXEL_TEXT_VECS_MAX:
                self._PIXEL_TEXT_VECS.clear()
            self._PIXEL_TEXT_VECS[thash] = vec_txt
        dot = na = nb = 0.0
        for x, y in zip(vec_img, vec_txt):
            dot += x * y
            na += x * x
            nb += y * y
        return dot / ((na**0.5) * (nb**0.5) or 1.0)

    def _ensure_visual_collection(self, dim: int) -> None:
        from qdrant_client.models import Distance, VectorParams

        client = self._visual_qdrant()
        existing = {c.name for c in client.get_collections().collections}
        if self.visual_collection_name not in existing:
            client.create_collection(
                self.visual_collection_name,
                vectors_config=VectorParams(size=dim, distance=Distance.COSINE),
            )
        self._visual_dim = dim

    def _write_image_pixel(self, path: str, meta: Dict[str, Any], caption: str = "") -> bool:
        """Embed an image's pixels and upsert one point into the visual
        collection. Best-effort: a failure must never break text ingest."""
        if not self._image_on():
            return False
        try:
            import uuid as _uuid

            from qdrant_client.models import PointStruct

            vec = self._embed_image(path)
            if self._visual_dim is None:
                self._ensure_visual_collection(len(vec))
            payload = dict(meta)
            payload["modality"] = "image"
            # Caption (OCR/Docling text) gives the reranker a text view of the hit.
            payload["caption"] = (caption or "")[:2000]
            # Stable id per source so re-ingest overwrites rather than duplicates.
            pid = str(_uuid.uuid5(_uuid.NAMESPACE_URL, str(meta.get("source") or path)))
            self._visual_qdrant().upsert(
                self.visual_collection_name,
                points=[PointStruct(id=pid, vector=vec, payload=payload)],
            )
            return True
        except Exception as e:
            logger.warning("image pixel embed failed for %s: %s", path, e)
            return False

    def _visual_search(self, query: str, k: int) -> List[Dict[str, Any]]:
        """Embed the text query with the VL model and search the visual
        collection. Returns candidate dicts in the same shape as hybrid hits so
        the reranker can merge them. Best-effort: errors yield no visual hits."""
        if not self._image_on():
            return []
        try:
            existing = {c.name for c in self._visual_qdrant().get_collections().collections}
            if self.visual_collection_name not in existing:
                return []
            vec = self._vl_embed(query)
            hits = (
                self._visual_qdrant()
                .query_points(self.visual_collection_name, query=vec, limit=k, with_payload=True)
                .points
            )
            out: List[Dict[str, Any]] = []
            for h in hits:
                payload = dict(h.payload or {})
                out.append(
                    {
                        "id": str(h.id),
                        "document": payload.get("caption") or payload.get("filename") or "",
                        "metadata": payload,
                        "similarity": round(float(h.score or 0.0), 6),
                        "search_type": "visual",
                    }
                )
            return out
        except Exception as e:
            logger.warning("visual search failed: %s", e)
            return []

    # Register-derived keys a caller never sets itself; stripped from the
    # metadata kept for retries so a re-index derives them afresh.
    _DERIVED_META = (
        "doc_id",
        "content_sha256",
        "doc_version",
        "_force",
        "_reparse",
        "_replaces",
    )

    def _ingest_file(
        self,
        fpath: str,
        meta: Dict[str, Any],
        stage_cb=None,
        *,
        force: bool = False,
        reparse: bool = False,
    ) -> Dict[str, Any]:
        """Index one file; with ``_replaces`` in ``meta``, then retire that document.

        Replacing is "index the new file, then delete the old document", in that
        order: a replacement that fails to index leaves the old one searchable.
        The replaced document is not a duplicate candidate for the new file.
        """
        from src import rag_documents as rd

        meta = dict(meta or {})
        replaces = meta.pop("_replaces", None)
        register = self._register() if replaces else None
        old = register.get(self.collection_name, replaces) if register else None
        outcome = self._ingest_one(
            fpath, meta, stage_cb, force=force, reparse=reparse, exclude_twin=replaces
        )
        if (
            old
            and old["status"] != rd.DELETED
            and outcome.get("status") != "failed"
            and outcome.get("doc_id") != replaces
        ):
            self.delete_document(doc_id=replaces)
            if old["source"] != meta.get("source", fpath):
                rd.delete_managed_file(old["source"])
            outcome["replaced"] = old["display_name"]
        return outcome

    def _ingest_one(
        self,
        fpath: str,
        meta: Dict[str, Any],
        stage_cb=None,
        *,
        force: bool = False,
        reparse: bool = False,
        exclude_twin: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Index one file through the document register.

        The register decides what work is needed before anything is parsed:

        * same document, same bytes, same pipeline → ``unchanged`` (nothing runs;
          a redundant stored copy of a re-upload is removed),
        * new upload whose bytes already exist under another name →
          ``duplicate`` (recorded, not indexed twice),
        * same document, new bytes → ``updated`` (new version replaces the old
          one atomically; older stored files are kept per ``RAG_KEEP_VERSIONS``),
        * otherwise ``indexed``/``reindexed``; a failure leaves the previous
          version searchable and is recorded on the document.

        ``force`` skips the unchanged/duplicate shortcuts; ``reparse``
        additionally bypasses the parse cache.
        """
        from src import rag_documents as rd

        meta = dict(meta or {})
        force = bool(meta.pop("_force", False)) or force
        reparse = bool(meta.pop("_reparse", False)) or reparse
        meta.setdefault("source", fpath)
        meta.setdefault("filename", os.path.basename(fpath))
        register = self._register()
        if register is None:
            docs = self._documents_for_file(fpath, meta, stage_cb=stage_cb)
            if not docs:
                return {"status": "failed", "chunks": 0, "error": _NO_TEXT_ERROR}
            return {
                "status": "indexed",
                "chunks": self._write_documents(docs, replace_sources=True),
            }

        coll = self.collection_name
        if not meta.get("logical_path"):
            # A file already known by its stored path keeps that identity (the
            # upload directory is also re-walked by "reload").
            known = register.by_source(coll, meta["source"])
            if known and known["status"] != rd.DELETED:
                meta["logical_path"] = known["logical_path"]
                meta["origin"] = known["origin"]
            elif register.retained_version(coll, meta["source"]):
                return {"status": "skipped", "chunks": 0, "reason": "older retained version"}
        rd.stamp_identity(meta, fpath)
        doc_id = meta["doc_id"]
        existing = register.get(coll, doc_id)
        live = existing if existing and existing["status"] != rd.DELETED else None
        result: Dict[str, Any] = {"doc_id": doc_id, "chunks": 0}
        row = {
            "logical_path": meta["logical_path"],
            "display_name": meta.get("filename") or os.path.basename(fpath),
            "origin": meta.get("origin") or rd.ORIGIN_DIRECTORY,
            "owner": meta.get("owner"),
            "scope": meta.get("scope"),
            "ingest_meta": {k: v for k, v in meta.items() if k not in self._DERIVED_META},
        }

        try:
            stat = os.stat(fpath)
            if (
                live
                and not force
                and live["source"] == meta["source"]
                and live.get("content_sha256")
                and live.get("size_bytes") == stat.st_size
                and live.get("mtime") == stat.st_mtime
            ):
                # Same path, size and mtime: trust the stored hash instead of
                # re-reading every (possibly multi-GB) file on each sync.
                sha = live["content_sha256"]
            else:
                sha = rd.file_sha256(fpath)
        except OSError as e:
            error = f"{type(e).__name__}: {e}"
            if not (live and live["status"] == rd.INDEXED):
                register.upsert(
                    coll, doc_id, **row, source=meta["source"], status=rd.FAILED, error=error
                )
            return {**result, "status": "failed", "error": error}
        meta["content_sha256"] = sha
        row.update(content_sha256=sha, size_bytes=stat.st_size, mtime=stat.st_mtime)
        lane = self._route_lane(fpath)
        pipeline_fp = rd.fingerprint(
            {
                "lane": lane,
                "lane_fp": self._lane_fingerprint(lane, meta) or "",
                "derive": self._derive_fingerprint(meta),
            }
        )
        row.update(lane=lane, pipeline_fingerprint=pipeline_fp)

        if (
            live
            and not force
            and live["status"] == rd.INDEXED
            and live["content_sha256"] == sha
            and live["pipeline_fingerprint"] == pipeline_fp
            and live["chunk_count"] > 0
        ):
            if meta["source"] != live["source"]:
                if os.path.isfile(live["source"]):
                    rd.delete_managed_file(meta["source"])
                else:
                    register.upsert(coll, doc_id, source=meta["source"])
            return {**result, "status": "unchanged", "version": live["version"]}

        if existing is None:
            version = 1
        elif existing["status"] == rd.DELETED or existing["content_sha256"] != sha:
            version = int(existing["version"] or 0) + 1
        else:
            version = int(existing["version"] or 1)
        result["version"] = version

        if (
            not force
            and row["origin"] in rd.DEDUPED_ORIGINS
            and not (live and live["status"] == rd.INDEXED)
        ):
            twin = register.find_by_sha(
                coll, sha, scope=meta.get("scope"), exclude_doc_id=(doc_id, exclude_twin)
            )
            if twin:
                register.upsert(
                    coll,
                    doc_id,
                    **row,
                    source=meta["source"],
                    version=version,
                    status=rd.DUPLICATE,
                    duplicate_of=twin["doc_id"],
                    chunk_count=0,
                    error=None,
                    warnings=[],
                    deleted_at=None,
                )
                return {**result, "status": "duplicate", "duplicate_of": twin["display_name"]}

        meta["doc_version"] = version
        report: Dict[str, Any] = {}
        try:
            docs = self._documents_for_file(
                fpath, meta, stage_cb=stage_cb, sha=sha, reparse=reparse, report=report
            )
            if not docs:
                raise _NoText(_NO_TEXT_ERROR)
            text_sha = report.get("text_sha256")
            # Same words, other bytes (re-saved DOCX, re-exported PDF): for a
            # new upload that is the duplicate case too — found only now,
            # after parsing, but still before anything is embedded.
            text_twin = (
                register.find_by_sha(
                    coll,
                    text_sha,
                    scope=meta.get("scope"),
                    exclude_doc_id=(doc_id, exclude_twin),
                    column="text_sha256",
                )
                if text_sha
                and not force
                and row["origin"] in rd.DEDUPED_ORIGINS
                and not (live and live["status"] == rd.INDEXED)
                else None
            )
            if text_twin:
                register.upsert(
                    coll,
                    doc_id,
                    **row,
                    source=meta["source"],
                    text_sha256=text_sha,
                    version=version,
                    status=rd.DUPLICATE,
                    duplicate_of=text_twin["doc_id"],
                    parse_cached=bool(report.get("parse_cached")),
                    chunk_count=0,
                    error=None,
                    warnings=[],
                    deleted_at=None,
                )
                return {
                    **result,
                    "status": "duplicate",
                    "duplicate_of": text_twin["display_name"],
                }
            chunks = self._write_documents(docs, replace_sources=True)
        except Exception as e:
            error = str(e) if isinstance(e, _NoText) else f"{type(e).__name__}: {e}"
            if live and live["status"] == rd.INDEXED:
                # The previous version stays searchable; the failed copy goes.
                if meta["source"] != live["source"]:
                    rd.delete_managed_file(meta["source"])
                register.upsert(coll, doc_id, error=f"Version {version} failed: {error}")
            else:
                register.upsert(
                    coll,
                    doc_id,
                    **row,
                    source=meta["source"],
                    version=version,
                    status=rd.FAILED,
                    duplicate_of=None,
                    chunk_count=0,
                    error=error,
                    warnings=[],
                    deleted_at=None,
                )
            return {**result, "status": "failed", "error": error}

        failures = report.get("failures") or []
        warnings = (
            [f"{len(failures)} extraction call(s) failed, e.g. {failures[0]}"] if failures else []
        )
        twin = register.find_by_sha(
            coll, sha, scope=meta.get("scope"), exclude_doc_id=(doc_id, exclude_twin)
        ) or (
            register.find_by_sha(
                coll,
                report["text_sha256"],
                scope=meta.get("scope"),
                exclude_doc_id=(doc_id, exclude_twin),
                column="text_sha256",
            )
            if report.get("text_sha256")
            else None
        )
        content_changed = bool(live) and live["content_sha256"] != sha
        register.upsert(
            coll,
            doc_id,
            **row,
            source=meta["source"],
            version=version,
            status=rd.INDEXED,
            text_sha256=report.get("text_sha256"),
            duplicate_of=twin["doc_id"] if twin else None,
            parse_cached=bool(report.get("parse_cached")),
            chunk_count=chunks,
            error=None,
            warnings=warnings,
            indexed_at=time.time(),
            deleted_at=None,
        )
        for expired in register.record_version(
            coll,
            doc_id,
            version,
            sha=sha,
            source=meta["source"],
            size_bytes=stat.st_size,
            chunk_count=chunks,
        ):
            rd.delete_managed_file(expired)
        if content_changed:
            # Uploads that were skipped as copies of the old content are no
            # longer copies of anything indexed: index them in their own right.
            for dup in register.duplicates_of(coll, doc_id):
                if os.path.isfile(dup["source"]):
                    self._ingest_file(dup["source"], dup["ingest_meta"], force=True)
        status = "updated" if content_changed else ("reindexed" if live else "indexed")
        return {
            **result,
            "status": status,
            "chunks": chunks,
            "parse_cached": bool(report.get("parse_cached")),
            "warnings": warnings,
        }

    def _ingest_entry(
        self, fpath: str, meta: Dict[str, Any], stage_cb=None, depth: int = 0
    ) -> List[Tuple[str, Dict[str, Any]]]:
        """Index one file; a container also indexes everything it holds.

        Returns one ``(path, outcome)`` per document touched. Never raises:
        a failure is an outcome.
        """
        from src import rag_formats as rf

        try:
            if Path(fpath).suffix.lower() in rf.CONTAINER_EXTS and self._register() is not None:
                return self._ingest_container(fpath, meta, stage_cb, depth)
            return [(fpath, self._ingest_file(fpath, meta, stage_cb=stage_cb))]
        except Exception as e:
            logger.error(f"index {fpath}: {e}")
            return [(fpath, {"status": "failed", "error": f"{type(e).__name__}: {e}"})]

    def _ingest_container(
        self, fpath: str, meta: Dict[str, Any], stage_cb=None, depth: int = 0
    ) -> List[Tuple[str, Dict[str, Any]]]:
        """ZIP archive or e-mail: unpack, then index every member as a document.

        Members get the container's logical path as prefix ("Akte.zip/Vertrag.pdf"),
        so they keep their identity across re-uploads of the container: unchanged
        members are skipped by hash, changed ones get a new version, and members
        missing from the new container are removed. An e-mail is a document
        itself (its text); an archive is listed with status ``container``.
        """
        from src import rag_documents as rd
        from src import rag_formats as rf

        meta = dict(meta or {})
        force = bool(meta.get("_force"))
        meta.setdefault("source", fpath)
        meta.setdefault("filename", os.path.basename(fpath))
        register = self._register()
        coll = self.collection_name
        if not meta.get("logical_path"):
            known = register.by_source(coll, meta["source"])
            if known and known["status"] != rd.DELETED:
                meta["logical_path"] = known["logical_path"]
                meta["origin"] = known["origin"]
        rd.stamp_identity(meta, fpath)
        doc_id = meta["doc_id"]
        is_email = Path(fpath).suffix.lower() in rf.EMAIL_EXTS
        results: List[Tuple[str, Dict[str, Any]]] = []

        sha = rd.file_sha256(fpath)
        existing = register.get(coll, doc_id)
        if is_email:
            # The mail's own text is a regular document (lane "email").
            own = self._ingest_file(fpath, {k: v for k, v in meta.items() if k != "doc_id"})
            results.append((fpath, own))
            if own.get("status") in ("failed", "unchanged", "duplicate", "skipped"):
                return results
        elif (
            existing
            and not force
            and existing["status"] == rd.CONTAINER
            and existing.get("content_sha256") == sha
        ):
            return [(fpath, {"status": "unchanged", "doc_id": doc_id})]

        container_meta = {k: v for k, v in meta.items() if k not in self._DERIVED_META}
        if depth >= rf.MAX_DEPTH:
            members: List[Tuple[str, Path]] = []
            error: Optional[str] = f"Nested deeper than {rf.MAX_DEPTH} containers; not unpacked"
        else:
            target = Path(rd.managed_uploads_dir()) / "_extracted" / doc_id / sha[:16]
            try:
                members, error = rf.container_members(fpath, target), None
            except rf.FormatError as e:
                members, error = [], str(e)
        if error and not is_email:
            register.upsert(
                coll,
                doc_id,
                logical_path=meta["logical_path"],
                display_name=meta["filename"],
                origin=meta.get("origin") or rd.ORIGIN_DIRECTORY,
                owner=meta.get("owner"),
                scope=meta.get("scope"),
                source=meta["source"],
                content_sha256=sha,
                status=rd.FAILED,
                chunk_count=0,
                error=error,
                ingest_meta=container_meta,
            )
            return [(fpath, {"status": "failed", "doc_id": doc_id, "error": error})]

        seen: Set[str] = set()
        for rel, path in members:
            child = {
                "source": str(path),
                "filename": os.path.basename(rel),
                "directory": str(path.parent),
                "type": Path(rel).suffix.lower(),
                "logical_path": f"{meta['logical_path']}/{rel}",
                "origin": meta.get("origin") or rd.ORIGIN_DIRECTORY,
                "container_doc_id": doc_id,
                "container_name": meta["filename"],
            }
            for key in ("owner", "scope", "redact_pii"):
                if meta.get(key) is not None:
                    child[key] = meta[key]
            seen.add(rd.make_doc_id(child["logical_path"], child.get("owner"), child.get("scope")))
            results.extend(self._ingest_entry(str(path), child, stage_cb, depth + 1))

        # Members dropped from a newer version of the container.
        for row in register.children(coll, doc_id):
            if row["doc_id"] not in seen:
                self.delete_document(doc_id=row["doc_id"])
                results.append((row["source"], {"status": "deleted", "doc_id": row["doc_id"]}))
        self._prune_extracted(doc_id)

        if not is_email:
            version = (existing or {}).get("version") or 0
            if not existing or existing.get("content_sha256") != sha:
                version += 1
            register.upsert(
                coll,
                doc_id,
                logical_path=meta["logical_path"],
                display_name=meta["filename"],
                origin=meta.get("origin") or rd.ORIGIN_DIRECTORY,
                owner=meta.get("owner"),
                scope=meta.get("scope"),
                source=meta["source"],
                content_sha256=sha,
                size_bytes=os.path.getsize(fpath),
                mtime=os.path.getmtime(fpath),
                version=version,
                status=rd.CONTAINER,
                lane="archive",
                chunk_count=0,
                error=None,
                warnings=[],
                ingest_meta=container_meta,
                indexed_at=time.time(),
                deleted_at=None,
            )
            results.append((fpath, {"status": "container", "doc_id": doc_id, "version": version}))
        elif error:
            register.upsert(coll, doc_id, warnings=[f"Attachments not indexed: {error}"])
        return results

    def _prune_extracted(self, doc_id: str) -> None:
        """Drop unpacked files of a container that no document points at any more."""
        import shutil

        from src import rag_documents as rd

        root = Path(rd.managed_uploads_dir()) / "_extracted" / doc_id
        if not root.is_dir():
            return
        register = self._register()
        used = {r["source"] for r in register.list(self.collection_name)}
        for path in sorted(root.rglob("*"), key=lambda p: len(p.parts), reverse=True):
            if path.is_file() and str(path) not in used:
                path.unlink(missing_ok=True)
            elif path.is_dir() and not any(path.iterdir()):
                path.rmdir()
        if root.is_dir() and not any(root.iterdir()):
            shutil.rmtree(root, ignore_errors=True)

    @staticmethod
    def _new_ingest_summary() -> Dict[str, Any]:
        return {
            "indexed_count": 0,
            "failed_count": 0,
            "errors": [],
            "outcomes": {
                "indexed": 0,
                "updated": 0,
                "reindexed": 0,
                "unchanged": 0,
                "duplicate": 0,
                "skipped": 0,
                "failed": 0,
                "deleted": 0,
                "container": 0,
            },
            "files": [],
        }

    @staticmethod
    def _tally(summary: Dict[str, Any], fpath: str, outcome: Dict[str, Any]) -> None:
        status = outcome.get("status") or "failed"
        summary["outcomes"][status] = summary["outcomes"].get(status, 0) + 1
        if outcome.get("replaced"):
            summary["outcomes"]["replaced"] = summary["outcomes"].get("replaced", 0) + 1
        summary["indexed_count"] += int(outcome.get("chunks") or 0)
        if status == "failed":
            summary["failed_count"] += 1
            summary["errors"].append(
                {"file": os.path.basename(fpath), "error": outcome.get("error") or "failed"}
            )
        # Per-file results for the job view; capped so a huge directory job
        # doesn't bloat the Redis job meta.
        if len(summary["files"]) < 500:
            summary["files"].append(
                {
                    "file": os.path.basename(fpath),
                    "status": status,
                    "doc_id": outcome.get("doc_id"),
                    "version": outcome.get("version"),
                    "chunks": int(outcome.get("chunks") or 0),
                    "error": outcome.get("error"),
                    "duplicate_of": outcome.get("duplicate_of"),
                    "replaced": outcome.get("replaced"),
                }
            )

    @staticmethod
    def _summary_message(summary: Dict[str, Any], suffix: str = "") -> str:
        o = summary["outcomes"]
        parts = [f"Indexed {summary['indexed_count']} chunks{suffix}"]
        for key, label in (
            ("updated", "new version(s)"),
            ("replaced", "replaced"),
            ("unchanged", "unchanged"),
            ("duplicate", "duplicate(s) skipped"),
            ("deleted", "removed (missing on disk)"),
        ):
            if o.get(key):
                parts.append(f"{o[key]} {label}")
        if summary["failed_count"]:
            parts.append(f"{summary['failed_count']} file(s) failed")
        return ", ".join(parts)

    def index_files(
        self,
        files: List[Tuple[str, Dict[str, Any]]],
        progress_cb=None,
        cancel_cb=None,
    ) -> Dict[str, Any]:
        """Index an explicit list of ``(path, metadata)`` pairs (uploads).

        Metadata may carry ``_force`` / ``_reparse`` (re-index and restore
        actions); they steer the register and are never stored on chunks.
        """
        if not self.healthy:
            return {
                "success": False,
                "indexed_count": 0,
                "failed_count": 0,
                "message": "RAG not available",
            }
        summary = self._new_ingest_summary()
        processed = 0
        total = len(files)

        def _progress(fpath: str, **extra: Any) -> None:
            if progress_cb:
                progress_cb(
                    {
                        "file": fpath,
                        "indexed_count": summary["indexed_count"],
                        "failed_count": summary["failed_count"],
                        "processed": processed,
                        "total": total,
                        "errors": summary["errors"],
                        "outcomes": summary["outcomes"],
                        **extra,
                    }
                )

        for fpath, meta in files:
            if cancel_cb and cancel_cb():
                return {
                    **summary,
                    "success": False,
                    "cancelled": True,
                    "processed": processed,
                    "total": total,
                    "message": f"Cancelled after {summary['indexed_count']} chunks",
                }

            # Per-page/per-image sub-progress for the slow VLM lanes, so the queue
            # advances within a single large file instead of jumping 0%→done.
            def _stage(done: int, sub_total: int, stage: str = "", _fp=fpath) -> None:
                _progress(_fp, sub_done=done, sub_total=sub_total, stage=stage)

            for path, outcome in self._ingest_entry(fpath, dict(meta or {}), stage_cb=_stage):
                self._tally(summary, path, outcome)
            processed += 1
            _progress(fpath)
        return {**summary, "success": True, "message": self._summary_message(summary)}

    def index_personal_documents(
        self,
        directory: str,
        file_extensions: Optional[set] = None,
        owner: Optional[str] = None,
        progress_cb=None,
        cancel_cb=None,
    ) -> Dict[str, Any]:
        """Sync one directory into the base.

        Unchanged files are skipped by content hash, changed files get a new
        version, and documents whose file is gone from disk are removed
        (tombstoned in the register) once the walk completes.
        """
        from src import rag_documents as rd

        if file_extensions is None:
            file_extensions = DEFAULT_FILE_EXTENSIONS

        summary = self._new_ingest_summary()

        def _progress(fpath: str, **extra: Any) -> None:
            if progress_cb:
                progress_cb(
                    {
                        "file": fpath,
                        "indexed_count": summary["indexed_count"],
                        "failed_count": summary["failed_count"],
                        "errors": summary["errors"],
                        "outcomes": summary["outcomes"],
                        **extra,
                    }
                )

        try:
            for root, _, files in os.walk(directory):
                for fname in files:
                    if cancel_cb and cancel_cb():
                        return {
                            **summary,
                            "success": False,
                            "cancelled": True,
                            "message": (
                                f"Cancelled after indexing {summary['indexed_count']} chunks "
                                f"from {directory}"
                            ),
                        }
                    fpath = os.path.join(root, fname)
                    ext = Path(fname).suffix.lower()
                    if ext not in file_extensions:
                        continue
                    meta = {
                        "source": fpath,
                        "filename": fname,
                        "directory": root,
                        "type": ext,
                    }
                    if owner:
                        meta["owner"] = owner

                    def _stage(done: int, sub_total: int, stage: str = "", _fp=fpath) -> None:
                        _progress(_fp, sub_done=done, sub_total=sub_total, stage=stage)

                    for path, outcome in self._ingest_entry(fpath, meta, stage_cb=_stage):
                        self._tally(summary, path, outcome)
                    _progress(fpath)

            register = self._register()
            if register is not None:
                for row in register.live_under(
                    self.collection_name, directory, rd.ORIGIN_DIRECTORY
                ):
                    if not os.path.exists(row["source"]):
                        self.delete_document(doc_id=row["doc_id"])
                        summary["outcomes"]["deleted"] += 1

            return {
                **summary,
                "success": True,
                "message": self._summary_message(summary, f" from {directory}"),
            }
        except Exception as e:
            logger.error(f"index_personal_documents {directory}: {e}")
            return {**summary, "success": False, "message": str(e)}

    # ------------------------------------------------------------------
    # Document register: inspection, deletion, legacy backfill
    # ------------------------------------------------------------------

    def _register_rows(self) -> Dict[str, Dict[str, Any]]:
        register = self._register()
        if register is None:
            return {}
        try:
            return {r["source"]: r for r in register.list(self.collection_name)}
        except Exception as e:
            logger.warning("document register unavailable: %s", e)
            return {}

    @staticmethod
    def _public_register_fields(row: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        if not row:
            return {"registered": False}
        return {
            "registered": True,
            "doc_id": row["doc_id"],
            "logical_path": row["logical_path"],
            "origin": row["origin"],
            "status": row["status"],
            "version": row["version"],
            "content_sha256": row.get("content_sha256") or "",
            "text_sha256": row.get("text_sha256") or "",
            "size_bytes": row.get("size_bytes"),
            "indexed_at": row.get("indexed_at"),
            "updated_at": row.get("updated_at"),
            "duplicate_of": row.get("duplicate_of"),
            "lane": row.get("lane") or "",
            "parse_cached": bool(row.get("parse_cached")),
            "pipeline_fingerprint": row.get("pipeline_fingerprint") or "",
            "error": row.get("error") or "",
            "warnings": row.get("warnings") or [],
            # Unpacked from an archive or e-mail: which one.
            "container": (row.get("ingest_meta") or {}).get("container_name") or "",
        }

    def document_detail(
        self, doc_id: Optional[str] = None, source: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        """Register row, version history and duplicates of one document."""
        register = self._register()
        if register is None:
            return None
        coll = self.collection_name
        row = register.get(coll, doc_id) if doc_id else register.by_source(coll, source or "")
        if not row:
            return None
        twin = register.get(coll, row["duplicate_of"]) if row.get("duplicate_of") else None
        return {
            **self._public_register_fields(row),
            "source": row["source"],
            "filename": row["display_name"],
            "owner": row.get("owner"),
            "scope": row.get("scope"),
            "chunks": row.get("chunk_count") or 0,
            "created_at": row.get("created_at"),
            "deleted_at": row.get("deleted_at"),
            "duplicate_of_name": twin["display_name"] if twin else "",
            "duplicate_of_source": twin["source"] if twin else "",
            "duplicates": [
                {"doc_id": d["doc_id"], "filename": d["display_name"]}
                for d in register.duplicates_of(coll, row["doc_id"])
            ],
            "versions": [
                {
                    "version": v["version"],
                    "content_sha256": v.get("content_sha256") or "",
                    "size_bytes": v.get("size_bytes"),
                    "status": v["status"],
                    "chunks": v.get("chunk_count") or 0,
                    "created_at": v["created_at"],
                    "file_available": bool(v["file_retained"]) and os.path.isfile(v["source"]),
                }
                for v in register.versions(coll, row["doc_id"])
            ],
        }

    def requeue_spec(
        self, doc_id: str, *, reparse: bool = False, version: Optional[int] = None
    ) -> Tuple[str, Dict[str, Any]]:
        """``(path, meta)`` to queue for re-indexing a document or restoring a version.

        Raises ``LookupError`` when the document or the retained file is gone.
        """
        from src import rag_documents as rd

        register = self._register()
        row = register.get(self.collection_name, doc_id) if register else None
        if not row or row["status"] == rd.DELETED:
            raise LookupError("Document is not in the register")
        path = row["source"]
        if version is not None:
            kept = register.version(self.collection_name, doc_id, int(version))
            if not kept or not kept["file_retained"]:
                raise LookupError(f"Version {version} has no retained file")
            path = kept["source"]
        if not os.path.isfile(path):
            raise LookupError("The stored file is no longer on disk")
        meta = {
            **(row.get("ingest_meta") or {}),
            "source": path,
            "logical_path": row["logical_path"],
            "origin": row["origin"],
            "_force": True,
            "_reparse": bool(reparse),
        }
        meta.setdefault("filename", row["display_name"])
        return path, meta

    def delete_document(
        self, source: Optional[str] = None, doc_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Remove a document's chunks and tombstone it in the register.

        Older retained upload files of the document are deleted here; the
        current stored file is left to the caller (routes decide whether a
        file is theirs to delete). Uploads that were skipped as duplicates of
        this document are queued for indexing in their own right.
        """
        from src import rag_documents as rd

        if not self.healthy:
            return {"removed": 0}
        register = self._register()
        coll = self.collection_name
        row = None
        if register is not None:
            row = register.get(coll, doc_id) if doc_id else register.by_source(coll, source or "")
        if row and row["status"] == rd.DELETED:
            row = None
        source = source or (row or {}).get("source")
        ids: Set[str] = set()
        try:
            if row:
                ids.update(
                    d.id
                    for d in self._store.filter_documents(
                        filters={"field": "meta.doc_id", "operator": "==", "value": row["doc_id"]}
                    )
                )
            if source and not (row and row["status"] == rd.DUPLICATE):
                ids.update(
                    d.id
                    for d in self._store.filter_documents(
                        filters={"field": "meta.source", "operator": "==", "value": source}
                    )
                )
            if ids:
                self._store.delete_documents(list(ids))
        except Exception as e:
            logger.error(f"delete_document failed: {e}")
            return {"removed": 0, "error": str(e)}
        if source:
            self._delete_visual(source)
        promoted: List[str] = []
        if row:
            for child in register.children(coll, row["doc_id"]):
                self.delete_document(doc_id=child["doc_id"])
                rd.delete_managed_file(child["source"])
            self._prune_extracted(row["doc_id"])
            for path in register.mark_deleted(coll, row["doc_id"]):
                if path != row["source"]:
                    rd.delete_managed_file(path)
            sha = row.get("content_sha256")
            if sha and not register.sha_referenced(sha):
                cache = self._parse_cache()
                if cache is not None:
                    cache.drop(sha)
            promoted = self._promote_duplicates(row["doc_id"])
        return {"removed": len(ids), "doc_id": (row or {}).get("doc_id"), "promoted": promoted}

    def _promote_duplicates(self, doc_id: str) -> List[str]:
        register = self._register()
        dups = [
            d
            for d in register.duplicates_of(self.collection_name, doc_id)
            if os.path.isfile(d["source"])
        ]
        if not dups:
            return []
        files = [(d["source"], {**d["ingest_meta"], "_force": True}) for d in dups]
        try:
            from src import rag_worker
            from src.rag_registry import base_for_collection

            rag_worker.start_index_files(
                files, owner=None, base_id=base_for_collection(self.collection_name)
            )
        except Exception as e:
            logger.warning("could not queue duplicates of %s for indexing: %s", doc_id, e)
            for path, meta in files:
                self._ingest_file(path, meta)
        return [d["display_name"] for d in dups]

    def _delete_visual(self, source: str) -> None:
        """Mirror a delete into the visual collection (best-effort)."""
        try:
            from qdrant_client.models import FieldCondition, Filter, MatchValue

            client = self._visual_qdrant()
            existing = {c.name for c in client.get_collections().collections}
            if self.visual_collection_name in existing:
                client.delete(
                    self.visual_collection_name,
                    points_selector=Filter(
                        must=[FieldCondition(key="source", match=MatchValue(value=source))]
                    ),
                )
        except Exception as e:
            logger.warning("visual delete_by_source failed: %s", e)

    def _set_chunk_meta(self, ids: List[str], fields: Dict[str, Any]) -> None:
        """Merge metadata into stored chunks without re-embedding them."""
        if not ids:
            return
        client = getattr(self._store, "_client", None)
        if client is not None and hasattr(client, "set_payload"):
            from haystack_integrations.document_stores.qdrant.converters import convert_id

            client.set_payload(
                collection_name=self.collection_name,
                payload=fields,
                points=[convert_id(i) for i in ids],
                key="meta",
                wait=True,
            )
            return
        # Stores without partial payload updates (tests: in-memory store).
        from dataclasses import replace

        from haystack.document_stores.types import DuplicatePolicy

        wanted = set(ids)
        docs = [d for d in self._store.filter_documents() if d.id in wanted]
        self._store.write_documents(
            [replace(d, meta={**(d.meta or {}), **fields}) for d in docs],
            policy=DuplicatePolicy.OVERWRITE,
        )

    def sync_register(self, hash_files: bool = True, progress_cb=None) -> Dict[str, Any]:
        """Bring the register in line with what is actually in the index.

        Chunks written before documents were registered get a ``doc_id`` (set
        in place, no re-embedding) and a register row with content hash,
        size and version 1. Uploads of the same name are never merged: the
        newest keeps the plain name, older copies get a distinct logical path
        so a later upload can only replace one of them. Registered documents
        whose chunks are gone from the index are marked failed so they can be
        re-indexed.
        """
        from src import rag_documents as rd

        if not self.healthy:
            return {"success": False, "message": "RAG not available"}
        register = self._register()
        if register is None:
            return {"success": False, "message": "No document register for this base"}
        coll = self.collection_name
        uploads = rd.managed_uploads_dir()
        groups: Dict[Tuple[Any, ...], List[Any]] = {}
        chunk_counts: Dict[str, int] = {}
        for d in self._read_documents():
            meta = d.meta or {}
            if meta.get("doc_id"):
                chunk_counts[meta["doc_id"]] = chunk_counts.get(meta["doc_id"], 0) + 1
                continue
            if not meta.get("source"):
                continue
            key = (meta["source"], meta.get("owner"), meta.get("scope"))
            groups.setdefault(key, []).append(d)

        def _mtime(path: str) -> float:
            try:
                return os.path.getmtime(path)
            except OSError:
                return 0.0

        # Newest upload per (name, owner, scope) claims the plain logical name.
        claimed: Set[str] = set()
        ordered = sorted(groups.items(), key=lambda item: -_mtime(item[0][0]))
        registered = 0
        total = len(ordered)
        for index, ((source, owner, scope), docs) in enumerate(ordered):
            meta = docs[0].meta or {}
            managed = rd.is_within(source, uploads)
            if managed:
                logical = meta.get("filename") or os.path.basename(source)
                origin = rd.ORIGIN_UPLOAD
            else:
                logical = os.path.abspath(source)
                origin = rd.ORIGIN_DIRECTORY
            doc_id = rd.make_doc_id(logical, owner, scope)
            taken = register.get(coll, doc_id)
            if doc_id in claimed or (
                taken and taken["status"] != rd.DELETED and taken["source"] != source
            ):
                logical = f"{logical} [{os.path.basename(source)}]"
                doc_id = rd.make_doc_id(logical, owner, scope)
            claimed.add(doc_id)
            sha = size = mtime = None
            if os.path.isfile(source):
                size = os.path.getsize(source)
                mtime = _mtime(source)
                if hash_files:
                    sha = rd.file_sha256(source)
            fields = {
                "doc_id": doc_id,
                "logical_path": logical,
                "origin": origin,
                "doc_version": 1,
            }
            if sha:
                fields["content_sha256"] = sha
            self._set_chunk_meta([d.id for d in docs], fields)
            ingest_meta = {
                k: v
                for k, v in meta.items()
                if k
                in ("source", "filename", "stored_filename", "directory", "type", "owner", "scope")
            }
            ingest_meta.update(logical_path=logical, origin=origin)
            lane = self._route_lane(source) if os.path.isfile(source) else ""
            pipeline_fp = None
            if lane:
                # Assume the legacy chunks match the current pipeline so the
                # next directory sync skips them instead of re-parsing all.
                pipeline_fp = rd.fingerprint(
                    {
                        "lane": lane,
                        "lane_fp": self._lane_fingerprint(lane, ingest_meta) or "",
                        "derive": self._derive_fingerprint(ingest_meta),
                    }
                )
            register.upsert(
                coll,
                doc_id,
                logical_path=logical,
                display_name=meta.get("filename") or os.path.basename(source),
                origin=origin,
                owner=owner,
                scope=scope,
                source=source,
                content_sha256=sha,
                size_bytes=size,
                mtime=mtime,
                version=1,
                status=rd.INDEXED,
                lane=lane,
                pipeline_fingerprint=pipeline_fp,
                chunk_count=len(docs),
                ingest_meta=ingest_meta,
                indexed_at=time.time(),
            )
            register.record_version(
                coll, doc_id, 1, sha=sha, source=source, size_bytes=size, chunk_count=len(docs)
            )
            registered += 1
            if progress_cb:
                progress_cb({"file": source, "processed": index + 1, "total": total})

        refreshed = missing = 0
        for row in register.list(coll):
            if row["status"] != rd.INDEXED:
                continue
            count = chunk_counts.get(row["doc_id"])
            if count is None:
                if row["doc_id"] in claimed:
                    continue
                register.upsert(
                    coll,
                    row["doc_id"],
                    status=rd.FAILED,
                    chunk_count=0,
                    error="No chunks in the index any more; re-index the document.",
                )
                missing += 1
            elif count != row["chunk_count"]:
                register.upsert(coll, row["doc_id"], chunk_count=count)
                refreshed += 1
        return {
            "success": True,
            "registered": registered,
            "refreshed": refreshed,
            "missing": missing,
            "message": (
                f"Registered {registered} legacy document(s), refreshed {refreshed}, "
                f"{missing} without chunks"
            ),
        }

    # ------------------------------------------------------------------
    # Direct text indexing (kept for compatibility)
    # ------------------------------------------------------------------

    def add_document(self, text: str, metadata: Dict[str, Any]) -> bool:
        if not self.healthy or not text or not isinstance(text, str):
            return False
        if not metadata or not isinstance(metadata, dict):
            return False
        try:
            from haystack.dataclasses import Document

            docs = self._split_extracted_documents([Document(content=text, meta=dict(metadata))])
            self._assign_sections(docs)
            self._write_documents(docs, replace_sources=True)
            return True
        except Exception as e:
            logger.error(f"add_document failed: {e}")
            return False

    def add_documents_batch(self, docs: List[tuple]) -> Dict[str, Any]:
        if not self.healthy:
            return {"success": False, "message": "RAG not available"}
        if not docs:
            return {"success": False, "message": "Empty document list"}
        valid = [(t, m) for t, m in docs if t and isinstance(t, str) and m and isinstance(m, dict)]
        if not valid:
            return {"success": False, "message": "No valid documents"}
        try:
            from haystack.dataclasses import Document

            hs_docs = []
            for text, meta in valid:
                parts = self._split_extracted_documents([Document(content=text, meta=dict(meta))])
                self._assign_sections(parts)
                hs_docs.extend(parts)
            added = self._write_documents(hs_docs, replace_sources=True)
            return {
                "success": True,
                "added_count": added,
                "total_count": len(docs),
                "failed_count": len(docs) - len(valid),
            }
        except Exception as e:
            logger.error(f"add_documents_batch failed: {e}")
            return {"success": False, "message": str(e)}

    # ------------------------------------------------------------------
    # Index management
    # ------------------------------------------------------------------

    def rebuild_index(self) -> bool:
        try:
            self._store = self._build_store(recreate=True)
            catalog = self._generation_catalog()
            if catalog:
                catalog.reset()
            register = self._register()
            if register is not None:
                register.drop_collection(self.collection_name)
            self._sparse_lang_cache = None
            self._retriever = None
            # Drop the visual collection too so a re-index (e.g. a VL-model swap
            # that changes the image vector dimension) starts clean.
            try:
                client = self._visual_qdrant()
                existing = {c.name for c in client.get_collections().collections}
                if self.visual_collection_name in existing:
                    client.delete_collection(self.visual_collection_name)
                self._visual_dim = None
            except Exception as e:
                logger.warning("visual collection rebuild cleanup failed: %s", e)
            self._healthy = True
            return True
        except Exception as e:
            logger.error(f"rebuild_index failed: {e}")
            self._healthy = False
            return False

    def point_count(self) -> Optional[int]:
        """Stored chunks in this collection (a cheap count, no scroll), or None."""
        if not self.healthy:
            return None
        try:
            return int(self._store.count_documents())
        except Exception as e:
            logger.debug("point_count failed: %s", e)
            return None

    def get_stats(self) -> Dict[str, Any]:
        if not self.healthy:
            return {"error": "RAG not available"}
        try:
            count = self._store.count_documents()
            return {
                "document_count": count,
                "embedding_model": f"{self._embed_model()} @ {self._embed_base()}",
                "persist_directory": self.persist_directory,
                "collection_name": self.collection_name,
                "vector_backend": self._backend,
                "sparse_model": self._sparse_model,
                "sparse_language": self._indexed_sparse_language(),
                "embedding_dim": self._dim,
                "rerank_enabled": bool(self._conf("rerank_url", "RERANK_URL")),
                "rerank_model": self._conf("rerank_model", "RERANK_MODEL"),
                "last_rerank_error": self._last_rerank_error,
                "healthy": True,
            }
        except Exception as e:
            logger.error(f"get_stats failed: {e}")
            return {"error": str(e), "healthy": False}

    # ------------------------------------------------------------------
    # Listing
    # ------------------------------------------------------------------

    def list_documents(
        self,
        scope: Optional[str] = None,
        exclude_scopes: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """Aggregate indexed chunks by source file → one row per document.

        Reads straight from Qdrant (the source of truth) so the UI shows what is
        actually searchable, including dir-indexed files, not just uploads.
        ``scope``/``exclude_scopes`` keep the SQL knowledge namespace and the
        ordinary knowledge base listed separately.
        """
        if not self.healthy:
            return []
        try:
            _filters = self._build_filters(scope=scope, exclude_scopes=exclude_scopes)
            chunks = self._read_documents(filters=_filters) if _filters else self._read_documents()
            registered = self._register_rows()
            agg: Dict[str, Dict[str, Any]] = {}
            for d in chunks:
                meta = d.meta or {}
                source = meta.get("source") or meta.get("filename") or "unknown"
                row = agg.get(source)
                if row is None:
                    row = {
                        "source": source,
                        "filename": meta.get("filename") or os.path.basename(str(source)),
                        "type": meta.get("type") or "",
                        "directory": meta.get("directory") or "",
                        "chunks": 0,
                    }
                    agg[source] = row
                row["chunks"] += 1
            for source, row in agg.items():
                row.update(self._public_register_fields(registered.get(source)))
            # Documents with no chunks of their own (failed or skipped as a
            # duplicate) exist only in the register but belong in the list.
            for source, reg in registered.items():
                if source in agg or reg["status"] == "indexed":
                    continue
                if scope and reg.get("scope") != scope:
                    continue
                if exclude_scopes and reg.get("scope") in exclude_scopes:
                    continue
                agg[source] = {
                    "source": source,
                    "filename": reg["display_name"],
                    "type": Path(source).suffix.lower(),
                    "directory": os.path.dirname(source),
                    "chunks": 0,
                    **self._public_register_fields(reg),
                }
            # Duplicate marking is computed from the listed rows, not stored:
            # it stays right when one copy is deleted or changes later. Two
            # documents are copies when they share the bytes *or* the text,
            # transitively (a byte copy of a re-saved file is one group).
            rows = list(agg.values())
            parent = list(range(len(rows)))

            def find(i: int) -> int:
                while parent[i] != i:
                    parent[i] = parent[parent[i]]
                    i = parent[i]
                return i

            first_by_key: Dict[str, int] = {}
            for i, row in enumerate(rows):
                for key in ("content_sha256", "text_sha256"):
                    value = row.get(key)
                    if not value:
                        continue
                    j = first_by_key.setdefault(f"{key}:{value}", i)
                    parent[find(i)] = find(j)
            sizes: Dict[int, int] = {}
            for i in range(len(rows)):
                sizes[find(i)] = sizes.get(find(i), 0) + 1
            for i, row in enumerate(rows):
                row["duplicate_count"] = sizes[find(i)] - 1
            return sorted(agg.values(), key=lambda r: str(r["filename"]).lower())
        except Exception as e:
            logger.error(f"list_documents failed: {e}")
            return []

    def get_document_chunks(self, source: str) -> List[Dict[str, Any]]:
        """Return every indexed chunk for one source file in audit-friendly order.

        Powers the ``/rag`` explorer's debug view: each row is the *stored* chunk
        text (exactly what the retriever sees) plus the meta that explains how it
        was indexed (section grouping, situating context, auto aux terms, code
        symbol/language, modality). Page-based documents are grouped by page
        (text first, then its figures); other documents retain ``seq`` order.
        Reads straight from Qdrant.
        """
        if not self.healthy:
            return []
        try:
            docs = self._read_documents(
                filters={"field": "meta.source", "operator": "==", "value": source}
            )
            rows: List[Dict[str, Any]] = []
            for d in docs:
                meta = dict(d.meta or {})
                rows.append(
                    {
                        "id": d.id,
                        "content": d.content or "",
                        "seq": meta.get("seq", 0),
                        "section_id": meta.get("section_id", ""),
                        "context": meta.get("context", ""),
                        "context_error": meta.get("context_error", ""),
                        "aux_terms": meta.get("aux_terms", ""),
                        "aux_terms_error": meta.get("aux_terms_error", ""),
                        "symbol": meta.get("symbol", ""),
                        "language": meta.get("language", ""),
                        "modality": meta.get("modality", ""),
                        "metadata": meta,
                    }
                )

            def _audit_order(row):
                meta = row.get("metadata") or {}
                page = meta.get("page")
                if isinstance(page, (int, float)) and not isinstance(page, bool):
                    modality_rank = 1 if row.get("modality") == "figure" else 0
                    return (0, int(page), modality_rank, row.get("seq") or 0)
                return (1, row.get("seq") or 0, 0, 0)

            return sorted(rows, key=_audit_order)
        except Exception as e:
            logger.error(f"get_document_chunks failed: {e}")
            return []

    def grep_chunks(
        self,
        query: str,
        *,
        limit: int = 200,
        scope: Optional[str] = None,
        exclude_scopes: Optional[List[str]] = None,
        all_words: bool = False,
    ) -> List[Dict[str, Any]]:
        """Literal (case-insensitive) keyword scan over every indexed chunk.

        Backs the ``/rag`` explorer's search box and ``grep_knowledge``.
        Deliberately *not* a vector search: the explorer is an audit tool, so
        "does this term exist in the index at all, and in which file" must answer
        exactly — a term the embedder happens to place far away would silently go
        missing otherwise. Filename, stored text and the embedded-but-hidden
        enrichment (context blurb, aux terms) are all matched, since any of them
        can be the reason a chunk retrieves. Spelling variants count as the term
        (see rag_term_match).

        With ``all_words``, when the phrase occurs nowhere, chunks holding all of
        its words are returned instead, each marked ``all_words``.
        """
        from src.rag_term_match import term_regex, word_regexes

        needle = (query or "").strip()
        if not needle:
            return []
        if not self.healthy:
            return FailedSearch(self._last_error or "the knowledge base is not available")
        try:
            docs = self._grep_documents(
                self._build_filters(scope=scope, exclude_scopes=exclude_scopes)
            )
            pattern = term_regex(needle)
            hits = [h for h in (_grep_hit(d, pattern) for d in docs) if h]
            words = word_regexes(needle) if all_words and not hits else []
            if words:
                for d in docs:
                    text = "\n".join(_grep_fields(d))
                    if all(w.search(text) for w in words):
                        hit = _grep_hit(d, words[0])
                        if hit:
                            hits.append({**hit, "all_words": True})
            hits.sort(key=lambda h: (str(h["filename"]).lower(), h.get("seq") or 0))
            return hits[: max(1, int(limit))]
        except Exception as e:
            logger.error(f"grep_chunks failed: {e}")
            return FailedSearch(f"{type(e).__name__}: {e}")

    def _grep_documents(self, filters: Optional[Dict[str, Any]]) -> List[Any]:
        """The chunks a term lookup scans, kept briefly: one turn often runs several
        lookups, and reading a whole collection from Qdrant is the slow part. The count
        check notices writes from the ingest worker, which runs in another process."""
        cache = self.__dict__.setdefault("_grep_cache", {})
        key = repr(filters)
        count = self._store.count_documents()
        cached = cache.get(key)
        if cached and cached[1] == count and time.time() - cached[0] < _GREP_CACHE_TTL_S:
            return cached[2]
        docs = self._read_documents(filters=filters) if filters else self._read_documents()
        cache.pop(key, None)
        if len(docs) <= _GREP_CACHE_MAX_CHUNKS:
            cache[key] = (time.time(), count, docs)
        return docs

    def update_chunk(self, source: str, chunk_id: str, content: str) -> bool:
        """Replace one chunk's text and re-embed it in place (same id + meta).

        Backs the explorer's inline editor. Looks the chunk up by ``source`` +
        ``id`` (so a stale id from the UI can't clobber an unrelated point),
        swaps in the edited text, and re-runs the normal dense+sparse embedding
        via ``_write_documents`` with OVERWRITE so the point is replaced, not
        duplicated. Any previously-cached ingest enrichment (``context`` /
        ``aux_terms``, computed from the *old* text) is dropped so the new vector
        reflects exactly what the editor shows — predictable for debugging.
        """
        if not self.healthy:
            return False
        text = (content or "").strip()
        if not text:
            return False
        self.__dict__.pop("_grep_cache", None)  # same count, new text
        try:
            from haystack.dataclasses import Document

            docs = self._read_documents(
                filters={"field": "meta.source", "operator": "==", "value": source}
            )
            target = next((d for d in docs if d.id == chunk_id), None)
            if target is None:
                return False
            meta = dict(target.meta or {})
            meta.pop("context", None)
            meta.pop("context_error", None)
            meta.pop("aux_terms", None)
            meta.pop("aux_terms_error", None)
            meta.pop("_ctx_orig", None)
            # Edited text no longer has valid offsets into the original section.
            # Isolate it from window merging until a source reindex rebuilds them.
            meta["section_id"] = f"edited-{chunk_id}"
            meta["split_id"] = 0
            meta.pop("split_idx_start", None)
            meta.pop("source_end", None)
            self._write_documents(
                [Document(id=chunk_id, content=text, meta=meta)], preserve_ids=True
            )
            return True
        except Exception as e:
            logger.error(f"update_chunk failed: {e}")
            return False

    def delete_chunk(self, source: str, chunk_id: str) -> bool:
        """Delete a single chunk by ``source`` + ``id`` (explorer debug action).

        Scoped to the source so a stale id from the UI can't remove an unrelated
        point. Returns True only when a matching chunk existed and was removed."""
        if not self.healthy:
            return False
        try:
            docs = self._store.filter_documents(
                filters={"field": "meta.source", "operator": "==", "value": source}
            )
            if not any(d.id == chunk_id for d in docs):
                return False
            self._store.delete_documents([chunk_id])
            return True
        except Exception as e:
            logger.error(f"delete_chunk failed: {e}")
            return False

    # ------------------------------------------------------------------
    # Delete by metadata
    # ------------------------------------------------------------------

    def remove_directory(self, directory: str) -> Dict[str, Any]:
        """Remove all chunks under ``directory`` (recursively) by a path-boundary
        match on each chunk's stored ``source`` — never a bare substring, so
        removing ``/docs`` won't touch ``/docs2`` or ``/docs_personal``."""
        if not self.healthy:
            return {"success": False, "message": "RAG not available"}
        directory = os.path.abspath(directory)
        try:
            all_docs = self._store.filter_documents()
            ids = [
                d.id
                for d in all_docs
                if isinstance((d.meta or {}).get("source"), str)
                and (
                    d.meta["source"] == directory or d.meta["source"].startswith(directory + os.sep)
                )
            ]
            if ids:
                self._store.delete_documents(ids)
            register = self._register()
            if register is not None:
                from src.rag_documents import is_within

                for row in register.list(self.collection_name):
                    if is_within(row["source"], directory):
                        register.mark_deleted(self.collection_name, row["doc_id"])
            return {
                "success": True,
                "removed_count": len(ids),
                "message": f"Removed {len(ids)} chunks",
            }
        except Exception as e:
            logger.error(f"remove_directory {directory}: {e}")
            return {"success": False, "message": str(e)}

    def delete_by_source(self, source: str) -> int:
        """Remove all chunks of the document stored at *source* (see delete_document)."""
        return int(self.delete_document(source=source).get("removed") or 0)

    def reindex_directory(
        self, directory: str, file_extensions: Optional[set] = None
    ) -> Dict[str, Any]:
        # Publish each file only after successful extraction, embedding and
        # verification. A failed file must leave its previous generation intact.
        index_result = self.index_personal_documents(directory, file_extensions)
        return {
            "success": index_result.get("success", False),
            "message": (
                f"Re-index for {directory}: replaced successfully processed sources, "
                f"{index_result.get('message', '')}"
            ),
            "removed_count": 0,
            "indexed_count": index_result.get("indexed_count", 0),
            "failed_count": index_result.get("failed_count", 0),
        }

    # ------------------------------------------------------------------
    # Convenience
    # ------------------------------------------------------------------

    def retrieve(self, query: str, k: int = 5) -> List[str]:
        return [r["document"] for r in self.search(query, k)]
