"""Keep saved model names working when a server starts serving another model.

A chat, the default/utility model settings, fallback chains and assistants
store a model *name*. When the vLLM container behind an endpoint is switched
to another model (``--served-model-name`` changes), every one of those names
points at a model the server no longer knows, and each request fails until
the user picks the new model everywhere by hand.

``follow_model`` decides which model to use instead:

* Read the endpoint's model list live (throttled; the background refresh may
  not have run since the container restarted), else use the cached one.
* The saved model is still served (or pinned by the admin): keep it.
* Not served and the endpoint serves exactly one chat model: use that one.
  That is the normal case for a vLLM container.
* Anything else (several models, list unknown, endpoint down): no decision.
  Callers keep the saved name; guessing among several models could silently
  put a chat on the wrong one.

Nothing is rewritten in bulk. A chat moves to the new model only when the
user writes in it again (routes/chat_routes.py); every answer keeps the name
of the model that wrote it in its own metadata, so old chats still show
which model answered them.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

logger = logging.getLogger(__name__)

# One live list fetch per endpoint per this many seconds, so a server that is
# down (or still loading after a restart) doesn't add a timeout to every turn.
_LIVE_TTL = 30.0
_LIVE_TIMEOUT = 3.0
_live: Dict[str, Tuple[float, Optional[List[str]]]] = {}
_live_lock = threading.Lock()

# Endpoint types that never answer chat requests.
_NON_CHAT_ENDPOINT_TYPES = ("image", "embedding", "speech")


def _ids(raw: Any) -> List[str]:
    if not raw:
        return []
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        # Pinned models may also be stored as comma/newline text.
        value = [p for p in str(raw).replace("\n", ",").split(",")]
    if not isinstance(value, list):
        return []
    out: List[str] = []
    for item in value:
        s = str(item or "").strip()
        if s and s not in out:
            out.append(s)
    return out


def served_models(ep: Any) -> List[str]:
    """Cached plus pinned model ids of an endpoint, without the hidden ones."""
    hidden = set(_ids(getattr(ep, "hidden_models", None)))
    merged: List[str] = []
    for m in _ids(getattr(ep, "cached_models", None)) + _ids(getattr(ep, "pinned_models", None)):
        if m not in merged and m not in hidden:
            merged.append(m)
    return merged


def is_chat_model_name(model: str) -> bool:
    from src.endpoint_resolver import _NON_CHAT_MODEL

    low = str(model or "").lower()
    return not any(p in low for p in _NON_CHAT_MODEL)


def _parse_model_list(data: Any) -> List[str]:
    if not isinstance(data, dict):
        return []
    ids = [m.get("id") for m in (data.get("data") or []) if isinstance(m, dict) and m.get("id")]
    if not ids:
        ids = [
            m.get("name") or m.get("model")
            for m in (data.get("models") or [])
            if isinstance(m, dict) and (m.get("name") or m.get("model"))
        ]
    return [str(i) for i in ids]


def _fetch_live(ep: Any) -> Optional[List[str]]:
    """The endpoint's model list right now, or None when it can't be read.

    Throttled per endpoint; a fresh list is also written to the endpoint's
    ``cached_models`` so the model picker shows it at once."""
    from src.endpoint_resolver import build_headers, build_models_url, normalize_base

    base = normalize_base(getattr(ep, "base_url", "") or "")
    if not base:
        return None
    key = f"{base}\x00{getattr(ep, 'api_key', None) or ''}"
    now = time.time()
    with _live_lock:
        hit = _live.get(key)
        if hit and now - hit[0] < _LIVE_TTL:
            return hit[1]
    ids: Optional[List[str]] = None
    try:
        from src.tls_overrides import llm_verify

        r = httpx.get(
            build_models_url(base),
            headers=build_headers(getattr(ep, "api_key", None), base),
            timeout=_LIVE_TIMEOUT,
            verify=llm_verify(),
        )
        if r.is_success:
            ids = _parse_model_list(r.json()) or None
    except Exception as e:
        logger.debug("model list of %s not readable: %s", base, e)
    with _live_lock:
        _live[key] = (time.time(), ids)
    if ids is not None:
        _store_cached_models(getattr(ep, "id", None), ids)
    return ids


def _store_cached_models(ep_id: Optional[str], ids: List[str]) -> None:
    if not ep_id:
        return
    try:
        from core.database import ModelEndpoint, SessionLocal

        db = SessionLocal()
        try:
            row = db.query(ModelEndpoint).filter(ModelEndpoint.id == ep_id).first()
            if row is not None and _ids(row.cached_models) != ids:
                row.cached_models = json.dumps(ids)
                db.commit()
        finally:
            db.close()
    except Exception as e:
        logger.debug("could not store model list of endpoint %s: %s", ep_id, e)


def _self_hosted(base_url: str) -> bool:
    try:
        from src.model_capabilities import is_self_hosted

        return is_self_hosted(base_url)
    except Exception:
        return False


def clear_live_cache() -> None:
    with _live_lock:
        _live.clear()


def follow_model(ep: Any, model: Optional[str], live: bool = True) -> Optional[str]:
    """The model to send for a saved ``model`` on endpoint ``ep``.

    Returns ``model`` itself while the endpoint serves it, the endpoint's only
    chat model when ``model`` is gone, or None when that can't be decided
    (see the module docstring).

    For our own model servers the list is read live (at most every
    ``_LIVE_TTL`` seconds per endpoint, ``live=False`` skips it): right after
    a container switch the cached list still holds the old name until the
    background refresh runs, and the first message would fail."""
    model = (model or "").strip()
    if not model or ep is None:
        return None
    if (getattr(ep, "model_type", None) or "llm") in _NON_CHAT_ENDPOINT_TYPES:
        return None
    served = served_models(ep)
    # Only our own model servers. A hosted API often doesn't list every model
    # it takes (deployment ids, unlisted previews), so a missing name there
    # is no sign of a model switch.
    if not _self_hosted(getattr(ep, "base_url", "") or ""):
        return model if model in served else None
    hidden = set(_ids(getattr(ep, "hidden_models", None)))
    if model in hidden:
        # The admin switched this one off on purpose; not a rename.
        return None
    candidates = served
    fresh = _fetch_live(ep) if live else None
    if fresh is not None:
        pinned = _ids(getattr(ep, "pinned_models", None))
        candidates = list(dict.fromkeys(m for m in fresh + pinned if m not in hidden))
    if model in candidates:
        return model
    chat = [m for m in candidates if is_chat_model_name(m)]
    if len(chat) == 1:
        return chat[0]
    return None


def endpoint_for_chat_url(chat_url: str, owner: Optional[str] = None) -> Any:
    """The enabled endpoint whose base URL a session's ``endpoint_url`` belongs to."""
    if not chat_url:
        return None
    from core.database import ModelEndpoint, SessionLocal
    from src.endpoint_resolver import build_chat_url, normalize_base

    url = chat_url.strip().rstrip("/")
    db = SessionLocal()
    try:
        q = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True)  # noqa: E712
        if owner:
            from src.auth_helpers import owner_filter

            q = owner_filter(q, ModelEndpoint, owner)
        for ep in q.all():
            base = normalize_base(ep.base_url or "").rstrip("/")
            if not base:
                continue
            variants = {base, base + "/chat/completions", build_chat_url(base).rstrip("/")}
            if url in variants or url.startswith(base + "/"):
                db.expunge(ep)
                return ep
    except Exception as e:
        logger.debug("endpoint lookup for %s failed: %s", chat_url, e)
    finally:
        db.close()
    return None
