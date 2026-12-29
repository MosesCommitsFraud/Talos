"""speech_model.py

Which model of a speech server turns speech into text. The server is asked, so
that swapping the model needs no change here. A name set by hand
(``video_asr_model`` in the RAG settings, or VIDEO_ASR_MODEL) wins as long as
the server has it.
"""

from __future__ import annotations

import io
import logging
import os
import threading
import time
import wave
from typing import Dict, List, Optional, Tuple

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


def served_models(base: str) -> List[str]:
    """What the server names, [] when it cannot be asked."""
    now = time.monotonic()
    with _lock:
        known = _served.get(base)
    if known and now - known[0] < _TTL_S:
        return known[1]
    names: List[str] = []
    try:
        r = httpx.get(f"{base}/models", timeout=3.0)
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


def _transcribes(base: str, model: str) -> bool:
    try:
        r = httpx.post(
            base + TRANSCRIBE,
            files={"file": ("silence.wav", _silence(), "audio/wav")},
            data={"model": model, "response_format": "json"},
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
        hit = next((n for n in names if _transcribes(base, n)), None)
        if hit is None:
            return names[0]
        _found[key] = hit
    return _found[key]
