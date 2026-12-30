"""speech_model.py

Which model of a speech server turns speech into text. The server is asked, so
that swapping the model needs no change here. A name set by hand
(``video_asr_model`` in the RAG settings, or VIDEO_ASR_MODEL) wins as long as
the server has it.

Which server that is: one with the type "speech" in the list of model servers,
chosen under the model defaults (``speech_endpoint_id``) or simply the first
one. The RAG settings and VIDEO_ASR_URL still work without such an entry.
"""

from __future__ import annotations

import io
import json
import logging
import os
import threading
import time
import uuid
import wave
from typing import Any, Dict, List, Mapping, Optional, Tuple

import httpx

logger = logging.getLogger(__name__)

TRANSCRIBE = "/audio/transcriptions"
_TTL_S = 30.0

_lock = threading.Lock()
# address -> (asked at, names), and (address, names) -> the one that transcribes
_served: Dict[str, Tuple[float, List[str]]] = {}
_found: Dict[Tuple[str, Tuple[str, ...]], str] = {}


def base_url(url: str) -> str:
    """``http://host:8003/v1/audio/transcriptions`` -> ``http://host:8003/v1``;
    "" for services/video_asr, which has one model and answers in its own form."""
    url = (url or "").strip().rstrip("/")
    return url[: -len(TRANSCRIBE)] if url.endswith(TRANSCRIBE) else ""


def _entry(base: str = "") -> Optional[Tuple[str, str, str]]:
    """(address, model, key) of the speech server in the model list: the one at
    ``base``, else the chosen one, else the first."""
    try:
        from core.database import ModelEndpoint, SessionLocal
        from src.endpoint_resolver import build_models_url, normalize_base
        from src.settings import get_setting

        with SessionLocal() as db:
            rows = (
                db.query(ModelEndpoint)
                .filter(ModelEndpoint.is_enabled == True, ModelEndpoint.model_type == "speech")  # noqa: E712
                .order_by(ModelEndpoint.created_at)
                .all()
            )
            found = [
                (
                    r.id,
                    build_models_url(normalize_base(r.base_url)).removesuffix("/models"),
                    r.api_key or "",
                )
                for r in rows
            ]
        if base:
            return next(((url, "", key) for _, url, key in found if url == base), None)
        chosen = str(get_setting("speech_endpoint_id", "") or "")
        for ep_id, url, key in found:
            if ep_id == chosen:
                return url, str(get_setting("speech_model", "") or ""), key
        return (found[0][1], "", found[0][2]) if found else None
    except Exception as e:
        logger.debug("speech: the model list can not be read: %s", e)
        return None


def auth_headers(base: str) -> Dict[str, str]:
    entry = _entry(base) if base else None
    return {"Authorization": f"Bearer {entry[2]}"} if entry and entry[2] else {}


# What export_env replaced: name -> (value of the environment, exported value).
_exported: Dict[str, Tuple[str, str]] = {}


def _env(name: str) -> str:
    value = os.environ.get(name, "")
    original, exported = _exported.get(name, ("", None))
    return (original if value == exported else value).strip()


def speech_server(cfg: Mapping[str, Any], rag: bool = False) -> Tuple[str, str]:
    """(transcription address, model set by hand) or ("", "").

    ``cfg`` is a RAG configuration. Its own address goes first for ``rag``;
    everything else goes by the model list first."""
    own = str(cfg.get("video_asr_url") or "").strip()
    own_model = str(cfg.get("video_asr_model") or "").strip()
    entry = None if rag and own else _entry()
    if entry:
        return entry[0] + TRANSCRIBE, entry[1]
    if own:
        return own, own_model or _env("VIDEO_ASR_MODEL")
    url = _env("VIDEO_ASR_URL")
    return url, (own_model or _env("VIDEO_ASR_MODEL")) if url else ""


def export_env(cfg: Mapping[str, Any]) -> None:
    """Hand the speech server of a resolved RAG configuration to the ingest code,
    which reads the environment. Without one the original values come back."""
    url = str(cfg.get("video_asr_url") or "").strip()
    model = str(cfg.get("video_asr_model") or "").strip()
    originals = {n: _env(n) for n in ("VIDEO_ASR_URL", "VIDEO_ASR_MODEL")}
    values = {
        "VIDEO_ASR_URL": url or originals["VIDEO_ASR_URL"],
        "VIDEO_ASR_MODEL": model if url else model or originals["VIDEO_ASR_MODEL"],
    }
    for name, value in values.items():
        _exported[name] = (originals[name], value)
        os.environ[name] = value


def add_configured_server() -> None:
    """Put the speech server from the RAG settings or the environment into the
    model list, once, so that it shows up where the other servers are."""
    from core.database import ModelEndpoint, SessionLocal
    from src.rag_config import global_config
    from src.settings import load_settings, save_settings

    settings = load_settings()
    if settings.get("speech_endpoint_added"):
        return
    base = base_url(speech_server(global_config(), rag=True)[0])
    if not base:
        return
    with SessionLocal() as db:
        # An entry for the same address is the admin's own, whatever its type.
        if not db.query(ModelEndpoint).filter(ModelEndpoint.base_url == base).first():
            names = served_models(base)
            db.add(
                ModelEndpoint(
                    id=uuid.uuid4().hex[:8],
                    name="Speech",
                    base_url=base,
                    is_enabled=True,
                    model_type="speech",
                    cached_models=json.dumps(names) if names else None,
                )
            )
            db.commit()
    settings["speech_endpoint_added"] = True
    save_settings(settings)


def served_models(base: str) -> List[str]:
    """What the server names, [] when it cannot be asked."""
    now = time.monotonic()
    with _lock:
        known = _served.get(base)
    if known and now - known[0] < _TTL_S:
        return known[1]
    names: List[str] = []
    try:
        r = httpx.get(f"{base}/models", headers=auth_headers(base), timeout=3.0)
        if r.status_code == 200:
            names = [str(m["id"]) for m in r.json().get("data") or [] if m.get("id")]
    except Exception as e:
        logger.debug("speech: %s names no models: %s", base, e)
    if names:
        with _lock:
            _served[base] = (now, names)
    return names


def _silence() -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(bytes(32000))
    return out.getvalue()


def transcribes(base: str, model: str) -> bool:
    """Whether a model turns speech into text, tried with a second of silence."""
    try:
        r = httpx.post(
            base + TRANSCRIBE,
            files={"file": ("silence.wav", _silence(), "audio/wav")},
            data={"model": model, "response_format": "json"},
            headers=auth_headers(base),
            timeout=15.0,
        )
        return r.status_code == 200
    except httpx.HTTPError:
        return False


def speech_model(url: str, pinned: Optional[str] = None) -> str:
    """The model to name in a request to ``url``, "" if there is nothing to go by."""
    if pinned is None:
        pinned = os.getenv("VIDEO_ASR_MODEL", "")
    pinned = pinned.strip()
    base = base_url(url)
    names = served_models(base) if base else []
    if not names or pinned in names:
        return pinned
    if pinned:
        logger.info("speech: %s does not have %s, it has %s", base, pinned, ", ".join(names))
    if len(names) == 1:
        return names[0]
    # Beside other models: a list does not say which one listens, silence does.
    key = (base, tuple(names))
    if key not in _found:
        hit = next((n for n in names if transcribes(base, n)), None)
        if hit is None:
            return names[0]
        _found[key] = hit
    return _found[key]
