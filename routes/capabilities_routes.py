"""Lightweight capability flags for the chat UI.

Tells the composer which knowledge sources are configured so it can show the
right control: a RAG+SQL mode dropdown when both are set up, a single toggle
when only one is, or nothing when neither is. User-level (not admin) — every
signed-in user needs it to render the composer.
"""

import logging

from fastapi import APIRouter, Query, Request

from src.auth_helpers import get_current_user

logger = logging.getLogger(__name__)


def _rag_configured() -> bool:
    try:
        from src.settings import get_setting

        cfg = get_setting("rag_pipeline", {})
        if not isinstance(cfg, dict) or cfg.get("enabled") is False:
            return False
        if str(cfg.get("provider") or "internal").strip().lower() == "external":
            return bool(
                str(cfg.get("external_url") or "").strip()
                and str(cfg.get("external_dataset_id") or "").strip()
            )
        return bool(
            str(cfg.get("qdrant_url") or "").strip() and str(cfg.get("embedding_url") or "").strip()
        )
    except Exception:
        return False


def _sql_configured() -> bool:
    try:
        from src.tool_implementations import _build_external_sql_url

        url, _ = _build_external_sql_url()
        return bool(url)
    except Exception:
        return False


def _sql_database_names() -> list[str]:
    """What "@" suggests in the composer; the server reads the name from the message."""
    try:
        from src.tool_implementations import _sql_connections

        return [c["name"] for c in _sql_connections()]
    except Exception:
        return []


def setup_capabilities_routes():
    router = APIRouter(prefix="/api", tags=["capabilities"])

    @router.get("/capabilities")
    def capabilities(request: Request):
        from routes.voice_routes import voice_capabilities
        from src.context_compactor import get_compact_threshold

        get_current_user(request)  # ensures auth context; value unused
        return {
            "rag": _rag_configured(),
            "sql": _sql_configured(),
            "sql_databases": _sql_database_names(),
            # Share of the context window at which a chat is compacted.
            "compact_threshold": get_compact_threshold(),
            # Live values, not just config: without a transport that works right
            # now the mic is hidden.
            **voice_capabilities(),
        }

    @router.get("/capabilities/reasoning")
    def reasoning_capabilities(
        request: Request,
        endpoint_id: str = Query(""),
        model: str = Query(""),
        refresh: bool = Query(False),
    ):
        """Effort levels the given model has and its default level —
        `efforts: []` when it only has the thinking on/off switch, so the
        composer can drop the slider.

        Per model, not global: the same endpoint alias has served both a
        generation with the effort knob and one without. Measured against the
        endpoint, or pinned by the admin in the endpoint editor
        (src/model_capabilities.py).
        """
        user = get_current_user(request)  # username, used for endpoint ownership
        result = {"efforts": [], "default": None, "source": "none"}
        try:
            from src.endpoint_resolver import resolve_endpoint_by_id
            from src.llm_core import supported_reasoning_efforts

            resolved = resolve_endpoint_by_id(endpoint_id, model, owner=user)
            if resolved:
                url, resolved_model, headers = resolved
                result = supported_reasoning_efforts(url, resolved_model, headers, refresh=refresh)
        except Exception as e:
            # A probe that can't run must not break the composer: no levels
            # means the binary toggle, which every model understands.
            logger.debug("reasoning capability probe failed: %s", e)
        return {
            "efforts": list(result.get("efforts") or []),
            "default": result.get("default"),
            "source": result.get("source", "none"),
        }

    return router
