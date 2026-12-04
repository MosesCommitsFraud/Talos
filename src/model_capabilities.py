# src/model_capabilities.py
"""Measure what a served model can do instead of guessing from its name.

Talos used to decide from keyword lists whether a model takes images and
which reasoning-effort levels it has. Every new model family (Qwen4, Inkling,
…) then needed a code change before images or the effort slider worked. This
module asks the endpoint instead:

* **Vision**: one chat request carrying a tiny generated PNG and
  ``max_tokens: 1``. Accepted means the model takes images; a 4xx whose
  image-free control request succeeds means it does not.
* **Effort levels**: the chat template is rendered with each candidate
  ``reasoning_effort`` value, with no value, and with a value no template
  knows. vLLM renders through ``POST /tokenize`` (no generation, real token
  ids); other servers fall back to ``usage.prompt_tokens`` of a one-token
  completion.
* **Server kind**: vLLM, LM Studio, Ollama, or another Talos (whose
  ``/v1/models`` must never be offered as a model server).

Only self-hosted endpoints are measured. A hosted API does not take
``chat_template_kwargs`` and every probe there costs money; callers keep their
name-based fallback for those.

An admin can pin any of these per model in the endpoint editor (column
``model_endpoints.model_capabilities``). A pinned value always wins over a
measurement.
"""

from __future__ import annotations

import base64
import ipaddress
import json
import logging
import re
import socket
import struct
import threading
import time
import zlib
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

# Names effort levels go by, in the order the slider shows them (faster →
# more thorough). This is the vocabulary to try, not a list of models: which
# of these a model honours is measured. "off"/"none" are left out on purpose:
# they mean "no thinking", which the thinking switch already covers.
EFFORT_VOCABULARY: Tuple[str, ...] = ("minimal", "low", "medium", "high", "xhigh", "max")
# A value no template knows. A template that validates its input rejects it;
# one that falls back to its default renders it like the default.
_EFFORT_SENTINEL = "talos-probe-no-such-level"
# What a client may send as a level: short, lowercase, no spaces. Anything
# else is dropped before it reaches the template.
EFFORT_NAME_RE = re.compile(r"^[a-z0-9_-]{1,24}$")

# Sampling profiles an admin can pin per model (llm_core picks the values):
# "qwen" = Qwen's published profile per thinking mode, "server" = send no
# sampling values, so the server's / checkpoint's defaults apply. Without a
# pin, a model whose name contains "qwen" gets the Qwen profile.
SAMPLING_PROFILES = ("qwen", "server")

_CONCLUSIVE_TTL = 3600  # seconds; endpoints get re-pointed at new checkpoints
_RETRY_TTL = 60  # an outage or a rejecting proxy must not stick for an hour
_SERVER_TTL = 300
_RECORD_TTL = 10  # endpoint rows (overrides, keys) are read per message

_lock = threading.Lock()
# (kind, url, model) -> (measured_at, value, ttl)
_cache: Dict[Tuple[str, str, str], Tuple[float, Any, int]] = {}


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _cache_get(kind: str, url: str, model: str) -> Tuple[bool, Any]:
    with _lock:
        hit = _cache.get((kind, url, model))
    if hit and time.time() - hit[0] < hit[2]:
        return True, hit[1]
    return False, None


def _cache_put(kind: str, url: str, model: str, value: Any, conclusive: bool) -> None:
    with _lock:
        _cache[(kind, url, model)] = (
            time.time(),
            value,
            _CONCLUSIVE_TTL if conclusive else _RETRY_TTL,
        )


def _verify() -> Any:
    """The same TLS verification the chat path uses (custom CA, or off)."""
    try:
        from src.tls_overrides import llm_verify

        return llm_verify()
    except Exception:
        return True


def _get(url: str, headers: Optional[Dict] = None, timeout: float = 3.0):
    return httpx.get(url, headers=headers, timeout=timeout, verify=_verify())


def clear_cache() -> None:
    """Forget every measurement and endpoint row (tests)."""
    with _lock:
        _cache.clear()
        _records.clear()


def invalidate_records() -> None:
    """Re-read endpoint rows on next use: pinned values or keys changed."""
    with _lock:
        _records.clear()


def api_root(chat_url: str) -> str:
    """Server root without the OpenAI path: ``http://h:8000/v1/chat/completions``
    becomes ``http://h:8000``. vLLM serves ``/tokenize`` and ``/version`` there."""
    base = (chat_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/completions", "/models", "/api/chat"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip("/")
            break
    if base.endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base


def models_url(chat_url: str) -> str:
    return api_root(chat_url) + "/v1/models"


def chat_completions_url(url: str) -> str:
    """Callers hand in either a base (``…/v1``) or a chat URL; probes and
    cache keys always use the chat URL."""
    url = (url or "").strip().rstrip("/")
    if url.endswith("/chat/completions"):
        return url
    try:
        from src.endpoint_resolver import normalize_base

        url = normalize_base(url)
    except Exception:
        pass
    return url + "/chat/completions"


def _probe_png() -> str:
    """A 32×32 white PNG as a data URL, built here so no asset ships for it."""
    width = height = 32
    raw = b"".join(b"\x00" + b"\xff\xff\xff" * width for _ in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


_PROBE_IMAGE = _probe_png()


def _is_private_ip(text: str) -> bool:
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return False
    if ip.is_loopback or ip.is_private or ip.is_link_local:
        return True
    # Tailscale's CGNAT range counts as ours, the same as a LAN address.
    return ip.version == 4 and ip in ipaddress.ip_network("100.64.0.0/10")


def is_self_hosted(url: str) -> bool:
    """True when the endpoint runs on our own machines: loopback, LAN,
    Docker host or tailnet. Decided by where the name resolves, not by a list
    of providers, so any internal hostname works. An endpoint the admin
    marked as API/proxy is never treated as self-hosted."""
    try:
        from src.model_context import _configured_endpoint_kind

        kind = _configured_endpoint_kind(url)
    except Exception:
        kind = None
    if kind in ("api", "proxy"):
        return False
    if kind == "local":
        return True
    host = (urlparse(url).hostname or "").strip("[]").lower()
    if not host:
        return False
    if host in ("localhost", "host.docker.internal") or _is_private_ip(host):
        return True
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    addrs = {info[4][0] for info in infos}
    return bool(addrs) and all(_is_private_ip(a) for a in addrs)


def may_probe(chat_url: str) -> bool:
    """Whether this endpoint gets measured: OpenAI-compatible and self-hosted."""
    try:
        from src.llm_core import _detect_provider

        if _detect_provider(chat_url) != "openai":
            return False
    except Exception:
        return False
    return is_self_hosted(chat_url)


# ---------------------------------------------------------------------------
# Endpoint records: admin-pinned capabilities and API keys
# ---------------------------------------------------------------------------

_records: Dict[str, Tuple[float, Optional[Dict[str, Any]]]] = {}


def parse_model_capabilities(raw: Any) -> Dict[str, Dict[str, Any]]:
    """Decode the ``model_capabilities`` column into ``{model: {...}}``.

    Per model: ``vision`` (bool, or absent/None for auto), ``efforts`` (list of
    levels; ``[]`` turns the slider off; absent/None for auto),
    ``effort_default`` (str), ``icon`` (str), ``sampling`` (one of
    SAMPLING_PROFILES; absent for auto) and ``passback`` (bool: send earlier
    steps' reasoning back; absent = the global setting). Junk is dropped, never
    raised.
    """
    if not raw:
        return {}
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: Dict[str, Dict[str, Any]] = {}
    for model, caps in data.items():
        if not isinstance(model, str) or not isinstance(caps, dict):
            continue
        clean: Dict[str, Any] = {}
        if isinstance(caps.get("vision"), bool):
            clean["vision"] = caps["vision"]
        efforts = caps.get("efforts")
        if isinstance(efforts, list):
            levels: List[str] = []
            for e in efforts:
                name = str(e or "").strip().lower()
                if EFFORT_NAME_RE.match(name) and name not in levels:
                    levels.append(name)
            clean["efforts"] = levels
            default = str(caps.get("effort_default") or "").strip().lower()
            if default in levels:
                clean["effort_default"] = default
        icon = caps.get("icon")
        if isinstance(icon, str) and icon.strip():
            clean["icon"] = icon.strip()[:200]
        if caps.get("sampling") in SAMPLING_PROFILES:
            clean["sampling"] = caps["sampling"]
        if isinstance(caps.get("passback"), bool):
            clean["passback"] = caps["passback"]
        if clean:
            out[model] = clean
    return out


def _base_for_compare(url: str) -> str:
    from src.endpoint_resolver import normalize_base

    return normalize_base(url).lower()


def endpoint_record(chat_url: str) -> Optional[Dict[str, Any]]:
    """The enabled endpoint whose base URL matches ``chat_url``:
    ``{"id", "headers", "capabilities"}``, or None. Cached briefly because
    the chat path asks for it on every message."""
    target = _base_for_compare(chat_url)
    if not target:
        return None
    now = time.time()
    with _lock:
        hit = _records.get(target)
    if hit and now - hit[0] < _RECORD_TTL:
        return hit[1]
    record: Optional[Dict[str, Any]] = None
    try:
        from core.database import ModelEndpoint, SessionLocal
        from src.endpoint_resolver import build_headers, normalize_base

        db = SessionLocal()
        try:
            rows = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True).all()  # noqa: E712
            for ep in rows:
                base = normalize_base(ep.base_url or "")
                if base.lower() != target:
                    continue
                record = {
                    "id": ep.id,
                    "headers": build_headers(ep.api_key, base),
                    "capabilities": parse_model_capabilities(
                        getattr(ep, "model_capabilities", None)
                    ),
                }
                break
        finally:
            db.close()
    except Exception as e:
        logger.debug("endpoint lookup for %s failed: %s", chat_url, e)
    with _lock:
        _records[target] = (now, record)
    return record


def manual_capabilities(chat_url: str, model: str) -> Dict[str, Any]:
    """What the admin pinned for this model, ``{}`` when nothing."""
    record = endpoint_record(chat_url)
    if not record:
        return {}
    return dict(record["capabilities"].get(model) or {})


def _headers_for(chat_url: str, headers: Optional[Dict]) -> Dict[str, str]:
    h = {"Content-Type": "application/json"}
    if headers:
        h.update(headers)
    else:
        record = endpoint_record(chat_url)
        if record:
            h.update(record["headers"])
    return h


# ---------------------------------------------------------------------------
# Server kind and model list
# ---------------------------------------------------------------------------


def list_served_models(
    chat_url: str, headers: Optional[Dict] = None, timeout: float = 3.0
) -> Optional[List[Dict[str, Any]]]:
    """The raw ``data`` entries of ``/v1/models``, or None when unreachable."""
    try:
        r = _get(models_url(chat_url), _headers_for(chat_url, headers), timeout)
        if not r.is_success:
            return None
        data = (r.json() or {}).get("data")
        return [m for m in data if isinstance(m, dict)] if isinstance(data, list) else None
    except Exception:
        return None


def detect_server(
    chat_url: str, headers: Optional[Dict] = None, timeout: float = 3.0
) -> Dict[str, Any]:
    """``{"kind": "vllm"|"lmstudio"|"ollama"|"talos"|"openai"|"unknown",
    "version": str|None}`` for the server behind ``chat_url``."""
    root = api_root(chat_url)
    found, value = _cache_get("server", root, "")
    if found:
        return value
    h = _headers_for(chat_url, headers)
    kind, version = "unknown", None
    models = list_served_models(chat_url, headers, timeout)
    owners = {str(m.get("owned_by") or "").lower() for m in models or []}
    if "talos" in owners:
        kind = "talos"
    elif "vllm" in owners:
        kind = "vllm"
    else:
        try:
            r = _get(root + "/api/v1/models", h, timeout)
            listed = (r.json() or {}).get("models") if r.is_success else None
            if (
                isinstance(listed, list)
                and listed
                and isinstance(listed[0], dict)
                and "key" in listed[0]
                and "architecture" in listed[0]
            ):
                kind = "lmstudio"
        except Exception:
            pass
    if kind == "unknown":
        try:
            r = _get(root + "/api/version", h, timeout)
            if r.is_success and isinstance((r.json() or {}).get("version"), str):
                kind = "ollama"
                version = r.json()["version"]
        except Exception:
            pass
    if kind == "vllm":
        try:
            r = _get(root + "/version", h, timeout)
            if r.is_success:
                version = (r.json() or {}).get("version")
        except Exception:
            pass
    if kind == "unknown" and models is not None:
        kind = "openai"
    result = {"kind": kind, "version": version}
    _cache_put("server", root, "", result, conclusive=kind != "unknown")
    return result


def served_model_entry(
    chat_url: str, model: str, headers: Optional[Dict] = None
) -> Optional[Dict[str, Any]]:
    """The ``/v1/models`` entry for ``model`` (vLLM adds ``root`` and
    ``max_model_len``), or None."""
    for m in list_served_models(chat_url, headers) or []:
        if m.get("id") == model:
            return m
    return None


# ---------------------------------------------------------------------------
# Probes
# ---------------------------------------------------------------------------


def _post(url: str, headers: Dict[str, str], payload: Dict, timeout: float):
    try:
        return httpx.post(url, headers=headers, json=payload, timeout=timeout, verify=_verify())
    except Exception as e:
        logger.debug("probe request to %s failed: %s", url, e)
        return None


def _is_rejection(r) -> bool:
    """A 4xx that is about the request, not about access or rate limits."""
    return r is not None and r.status_code in (400, 404, 422)


def probe_vision(
    chat_url: str, model: str, headers: Optional[Dict] = None, timeout: float = 30.0
) -> Optional[bool]:
    """True/False when measured, None when the answer is unclear (endpoint
    down, auth error, rate limit, or the image-free control also failed)."""
    h = _headers_for(chat_url, headers)
    base_payload = {
        "model": model,
        "max_tokens": 1,
        "temperature": 0,
        # Keep the probe to one token on hybrid thinking models.
        "chat_template_kwargs": {"enable_thinking": False},
    }
    with_image = {
        **base_payload,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Colour?"},
                    {"type": "image_url", "image_url": {"url": _PROBE_IMAGE}},
                ],
            }
        ],
    }
    r = _post(chat_url, h, with_image, timeout)
    if r is not None and r.is_success:
        return True
    if not _is_rejection(r):
        return None
    control = {**base_payload, "messages": [{"role": "user", "content": "Hi"}]}
    c = _post(chat_url, h, control, timeout)
    if c is not None and c.is_success:
        return False
    return None


_RENDER_MESSAGES = [{"role": "user", "content": "hi"}]


def _render(
    chat_url: str,
    model: str,
    headers: Dict[str, str],
    kwargs: Dict[str, Any],
    use_tokenize: bool,
    timeout: float,
) -> Tuple[str, Any]:
    """Render the prompt with ``chat_template_kwargs=kwargs``.

    Returns ``("ok", rendering)``, ``("rejected", None)`` when the server
    refused that value, or ``("error", None)`` when it could not answer.
    ``rendering`` is the token-id tuple (vLLM) or the prompt token count.
    """
    if use_tokenize:
        payload = {
            "model": model,
            "messages": _RENDER_MESSAGES,
            "add_generation_prompt": True,
            "chat_template_kwargs": kwargs,
        }
        r = _post(api_root(chat_url) + "/tokenize", headers, payload, timeout)
        if r is not None and r.is_success:
            tokens = (r.json() or {}).get("tokens")
            if isinstance(tokens, list):
                return "ok", tuple(tokens)
            return "error", None
        if r is not None and r.status_code in (400, 422):
            return "rejected", None
        return "error", None
    payload = {
        "model": model,
        "messages": _RENDER_MESSAGES,
        "max_tokens": 1,
        "chat_template_kwargs": kwargs,
    }
    r = _post(chat_url, headers, payload, timeout)
    if r is not None and r.is_success:
        try:
            return "ok", int(r.json()["usage"]["prompt_tokens"])
        except Exception:
            return "error", None
    if r is not None and r.status_code in (400, 422):
        return "rejected", None
    return "error", None


def probe_efforts(
    chat_url: str,
    model: str,
    headers: Optional[Dict] = None,
    timeout: float = 15.0,
    use_tokenize: Optional[bool] = None,
) -> Dict[str, Any]:
    """Which ``reasoning_effort`` values change the rendered prompt.

    Returns ``{"efforts": [...], "default": str|None, "conclusive": bool,
    "ambiguous_default": bool}``. ``efforts`` is empty when the model has
    fewer than two levels, so callers show the plain thinking toggle.

    How a level counts as real:

    * the template rejects the sentinel → every level it accepts is real;
    * the template renders the sentinel → a level is real when it renders
      differently from the sentinel.

    The level that renders exactly like "no value" is the model's default. If
    the sentinel itself renders like "no value" (the template silently falls
    back), the default level cannot be told apart from unknown names; it is
    then left off and ``ambiguous_default`` is set, so the admin can pin the
    full list in the endpoint editor.
    """
    h = _headers_for(chat_url, headers)
    if use_tokenize is None:
        use_tokenize = detect_server(chat_url, headers)["kind"] == "vllm"

    def render(kwargs: Dict[str, Any]) -> Tuple[str, Any]:
        return _render(chat_url, model, h, kwargs, use_tokenize, timeout)

    empty = {"efforts": [], "default": None, "conclusive": False, "ambiguous_default": False}
    base_state, baseline = render({})
    if base_state != "ok":
        # /tokenize can be missing behind a proxy; try the completion path once.
        if use_tokenize:
            return probe_efforts(chat_url, model, headers, timeout, use_tokenize=False)
        return empty
    sentinel_state, sentinel = render({"reasoning_effort": _EFFORT_SENTINEL})
    if sentinel_state == "error":
        return empty
    rendered: Dict[str, Tuple[str, Any]] = {
        level: render({"reasoning_effort": level}) for level in EFFORT_VOCABULARY
    }
    conclusive = all(state != "error" for state, _ in rendered.values())

    if sentinel_state == "rejected":
        valid = [lv for lv, (state, _) in rendered.items() if state == "ok"]
        ambiguous = False
    else:
        valid = [
            lv for lv, (state, value) in rendered.items() if state == "ok" and value != sentinel
        ]
        ambiguous = sentinel == baseline
    if use_tokenize:
        # Two names with the same token ids are one level (Qwen3.8 accepts
        # "high" but renders it exactly like "xhigh"); keep the later name.
        # Prompt-token counts can't tell this apart from two real levels of
        # equal length, so only real token ids are merged.
        last_name = {rendered[lv][1]: lv for lv in valid}
        valid = [lv for lv in valid if last_name[rendered[lv][1]] == lv]
    default = next((lv for lv in valid if rendered[lv][1] == baseline), None)
    if len(valid) < 2:
        valid, default = [], None
    return {
        "efforts": valid,
        "default": default,
        "conclusive": conclusive,
        "ambiguous_default": ambiguous and bool(valid),
    }


def probe_chat(
    chat_url: str, model: str, headers: Optional[Dict] = None, timeout: float = 30.0
) -> Optional[bool]:
    """Whether ``model`` answers chat completions at all. Embedding and
    reranker models on vLLM refuse them with a 4xx. None when unclear."""
    r = _post(
        chat_url,
        _headers_for(chat_url, headers),
        {
            "model": model,
            "messages": [{"role": "user", "content": "Hi"}],
            "max_tokens": 1,
            "chat_template_kwargs": {"enable_thinking": False},
        },
        timeout,
    )
    if r is not None and r.is_success:
        return True
    if _is_rejection(r):
        return False
    return None


def _ollama_root(chat_url: str) -> str:
    return api_root(chat_url).removesuffix("/api")


def ollama_vision(chat_url: str, model: str, timeout: float = 3.0) -> Optional[bool]:
    """Ollama lists ``capabilities`` (``"vision"``) in ``/api/show``."""
    try:
        r = _post(_ollama_root(chat_url) + "/api/show", {}, {"model": model}, timeout)
        if r is None:
            return None
        if not r.is_success:
            return None
        caps = (r.json() or {}).get("capabilities")
        if isinstance(caps, list):
            return "vision" in caps
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# Resolved answers: pinned > measured
# ---------------------------------------------------------------------------


def measured_vision(
    chat_url: str, model: str, headers: Optional[Dict] = None, refresh: bool = False
) -> Optional[bool]:
    """The measured answer (cached), or None when it cannot be measured."""
    chat_url = chat_completions_url(chat_url)
    if not refresh:
        found, value = _cache_get("vision", chat_url, model)
        if found:
            return value
    if not may_probe(chat_url):
        return None
    value = None
    if detect_server(chat_url, headers)["kind"] == "ollama":
        value = ollama_vision(chat_url, model)
    if value is None:
        value = probe_vision(chat_url, model, headers)
    logger.info("[vision-probe] %s @ %s → %s", model, chat_url, value)
    _cache_put("vision", chat_url, model, value, conclusive=value is not None)
    return value


def vision_support(
    chat_url: str, model: str, headers: Optional[Dict] = None, refresh: bool = False
) -> Tuple[Optional[bool], str]:
    """``(answer, source)``; source is ``"manual"``, ``"probe"`` or
    ``"unknown"`` (answer None: the caller decides by its own fallback)."""
    pinned = manual_capabilities(chat_url, model).get("vision")
    if isinstance(pinned, bool):
        return pinned, "manual"
    value = measured_vision(chat_url, model, headers, refresh)
    return (value, "probe") if value is not None else (None, "unknown")


def measured_efforts(
    chat_url: str, model: str, headers: Optional[Dict] = None, refresh: bool = False
) -> Dict[str, Any]:
    chat_url = chat_completions_url(chat_url)
    if not refresh:
        found, value = _cache_get("efforts", chat_url, model)
        if found:
            return value
    if not may_probe(chat_url):
        return {"efforts": [], "default": None, "conclusive": False, "ambiguous_default": False}
    result = probe_efforts(chat_url, model, headers)
    logger.info(
        "[effort-probe] %s @ %s → %s (default %s%s)",
        model,
        chat_url,
        result["efforts"] or "none",
        result["default"],
        ", ambiguous" if result["ambiguous_default"] else "",
    )
    _cache_put("efforts", chat_url, model, result, conclusive=result["conclusive"])
    return result


_background: set = set()


def _measure_in_background(chat_url: str, model: str, headers: Optional[Dict]) -> None:
    key = (chat_completions_url(chat_url), model)
    with _lock:
        if key in _background:
            return
        _background.add(key)

    def run() -> None:
        try:
            measured_efforts(chat_url, model, headers)
        except Exception as e:
            logger.debug("background effort probe failed: %s", e)
        finally:
            with _lock:
                _background.discard(key)

    threading.Thread(target=run, name="effort-probe", daemon=True).start()


def effort_support(
    chat_url: str,
    model: str,
    headers: Optional[Dict] = None,
    refresh: bool = False,
    probe: bool = True,
) -> Dict[str, Any]:
    """``{"efforts": [...], "default": str|None, "source": "manual"|"probe"|"none"}``.

    An empty list means no slider (the thinking toggle stays). With
    ``probe=False`` (the request path) nothing waits on the endpoint: a cache
    miss answers "none" and measures in the background for the next call."""
    pinned = manual_capabilities(chat_url, model)
    if isinstance(pinned.get("efforts"), list):
        return {
            "efforts": list(pinned["efforts"]),
            "default": pinned.get("effort_default"),
            "source": "manual",
        }
    if not probe and not refresh:
        found, cached = _cache_get("efforts", chat_completions_url(chat_url), model)
        if not found:
            if may_probe(chat_url):
                _measure_in_background(chat_url, model, headers)
            return {"efforts": [], "default": None, "source": "none"}
        result = cached
    else:
        result = measured_efforts(chat_url, model, headers, refresh)
    return {
        "efforts": list(result["efforts"]),
        "default": result["default"],
        "source": "probe" if result["efforts"] else "none",
    }


def cached_measurements(chat_url: str, model: str) -> Dict[str, Any]:
    """Last measurement without probing, for the endpoint editor."""
    chat_url = chat_completions_url(chat_url)
    out: Dict[str, Any] = {}
    found, vision = _cache_get("vision", chat_url, model)
    if found:
        out["vision"] = vision
    found, efforts = _cache_get("efforts", chat_url, model)
    if found:
        out["efforts"] = efforts["efforts"]
        out["effort_default"] = efforts["default"]
        out["ambiguous_default"] = efforts["ambiguous_default"]
    return out
