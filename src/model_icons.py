# src/model_icons.py
"""Brand icons for models, found without a mapping table.

The UI used one hard-coded Qwen mark for every model. Here each model gets an
icon from what can be read off it:

1. what the admin pinned in the endpoint editor (an icon key or an upload);
2. the model name itself (``qwen4-35b-a3b`` → ``qwen``, ``claude-sonnet-4`` →
   ``claude``), and the served path vLLM reports as ``root``;
3. the Hugging Face organisation behind it: the ``org/`` of an HF id, or for
   a local path one search on huggingface.co, following ``base_model`` so a
   community quant leads back to its original publisher;
4. the endpoint's host for hosted APIs (``api.anthropic.com`` → ``anthropic``).

A key counts when the one-colour LobeHub icon set ships it
(web/scripts/copy-model-icons.mjs writes the index). Without a key the HF
organisation's profile picture is used, downloaded once and served by Talos.
Without any of that the UI shows its neutral icon. Only model and organisation
names leave the server, and only to huggingface.co; offline, steps 1, 2 and 4
still work.

Network lookups never run on the request path: a miss answers with what is
known locally and resolves in the background for the next request.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlparse

import httpx

from src.constants import BASE_DIR, DATA_DIR

logger = logging.getLogger(__name__)

ICON_DIRS = (
    os.path.join(BASE_DIR, "web", "dist", "model-icons"),
    os.path.join(BASE_DIR, "web", "public", "model-icons"),
)
STORE_DIR = os.path.join(DATA_DIR, "model-icons")
AVATAR_DIR = os.path.join(STORE_DIR, "avatars")
UPLOAD_DIR = os.path.join(STORE_DIR, "uploads")
_ORG_CACHE_FILE = os.path.join(STORE_DIR, "hf-orgs.json")

KEY_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,63}$")
ORG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
UPLOAD_NAME_RE = re.compile(r"^[a-f0-9]{32}\.(png|jpg|webp|svg)$")
_HF = "https://huggingface.co"
_MISS_TTL = 86400  # a failed lookup is retried after a day
_MAX_IMAGE_BYTES = 256 * 1024

_lock = threading.Lock()
_index: Optional[set] = None
_index_time = 0.0
_orgs: Optional[Dict[str, Dict[str, Any]]] = None
_pending: set = set()


# ---------------------------------------------------------------------------
# The shipped icon set
# ---------------------------------------------------------------------------


def icon_dir() -> Optional[str]:
    for d in ICON_DIRS:
        if os.path.isfile(os.path.join(d, "index.json")):
            return d
    return None


def available_keys() -> set:
    """Keys of the shipped one-colour icons; re-read every minute."""
    global _index, _index_time
    now = time.time()
    with _lock:
        if _index is not None and now - _index_time < 60:
            return _index
    keys: set = set()
    d = icon_dir()
    if d:
        try:
            with open(os.path.join(d, "index.json"), encoding="utf-8") as fh:
                keys = {k for k in (json.load(fh) or {}).get("keys", []) if isinstance(k, str)}
        except (OSError, ValueError):
            keys = set()
    with _lock:
        _index, _index_time = keys, now
    return keys


def brand_icon_path(key: str) -> Optional[str]:
    if not KEY_RE.match(key or "") or key not in available_keys():
        return None
    d = icon_dir()
    path = os.path.join(d, key + ".svg") if d else ""
    return path if path and os.path.isfile(path) else None


# ---------------------------------------------------------------------------
# Candidate keys
# ---------------------------------------------------------------------------


def name_keys(text: str) -> List[str]:
    """Alphabetic word stems of a model name or path, in order:
    ``/models/Qwen4-35B-A3B-NVFP4`` → ``qwen``, ``b``, ``a``, ``nvfp`` …
    Only stems the icon set has will matter."""
    base = (text or "").strip().rstrip("/").split("/")[-1].lower()
    out: List[str] = []
    for token in re.split(r"[^a-z0-9]+", base):
        stem = re.match(r"[a-z]+", token)
        if stem and len(stem.group(0)) >= 2 and stem.group(0) not in out:
            out.append(stem.group(0))
    return out


def org_keys(org: str) -> List[str]:
    """``deepseek-ai`` → deepseek-ai, deepseekai, deepseek; ``mistralai`` →
    mistralai, mistral; ``meta-llama`` → meta-llama, metallama, meta."""
    o = (org or "").strip().lower()
    if not o:
        return []
    out = [o, o.replace("-", "").replace("_", "")]
    for suffix in ("-ai", "ai", "-org", "-labs", "labs", "-inc", "-research"):
        if o.endswith(suffix) and len(o) > len(suffix) + 1:
            out.append(o[: -len(suffix)].rstrip("-_"))
    out.append(re.split(r"[-_.]", o)[0])
    return list(dict.fromkeys(k for k in out if k))


def host_keys(chat_url: str) -> List[str]:
    """``https://api.anthropic.com/v1`` → ``anthropic``. Self-hosted
    endpoints have no brand in their host."""
    host = (urlparse(chat_url or "").hostname or "").lower()
    parts = [p for p in host.split(".") if p]
    if len(parts) < 2 or parts[-1].isdigit():
        return []
    return [parts[-2]]


def _first_available(*candidate_lists: List[str]) -> Optional[str]:
    keys = available_keys()
    for candidates in candidate_lists:
        for k in candidates:
            if k in keys:
                return k
    return None


def _mask(key: str) -> Dict[str, str]:
    return {"kind": "mask", "key": key, "url": f"/api/model-icons/brand/{key}"}


# ---------------------------------------------------------------------------
# Hugging Face organisation (network, cached on disk)
# ---------------------------------------------------------------------------


def _load_orgs() -> Dict[str, Dict[str, Any]]:
    global _orgs
    with _lock:
        if _orgs is not None:
            return _orgs
    data: Dict[str, Dict[str, Any]] = {}
    try:
        with open(_ORG_CACHE_FILE, encoding="utf-8") as fh:
            raw = json.load(fh)
            if isinstance(raw, dict):
                data = {k: v for k, v in raw.items() if isinstance(v, dict)}
    except (OSError, ValueError):
        pass
    with _lock:
        _orgs = data
    return data


def _save_orgs() -> None:
    try:
        os.makedirs(STORE_DIR, exist_ok=True)
        tmp = _ORG_CACHE_FILE + ".tmp"
        with _lock:
            payload = json.dumps(_orgs or {}, indent=1)
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp, _ORG_CACHE_FILE)
    except OSError as e:
        logger.debug("could not save HF org cache: %s", e)


def _hf_get(path: str, timeout: float = 8.0):
    return httpx.get(_HF + path, timeout=timeout, follow_redirects=False)


def _base_model_org(repo_id: str) -> Optional[str]:
    """The publisher a repo derives from (``base_model``), else its author."""
    try:
        r = _hf_get("/api/models/" + quote(repo_id, safe="/"))
        if not r.is_success:
            return None
        info = r.json() or {}
        base = (info.get("cardData") or {}).get("base_model")
        if isinstance(base, list):
            base = base[0] if base else None
        if isinstance(base, str) and "/" in base:
            return base.split("/")[0]
        author = info.get("author")
        return author if isinstance(author, str) else None
    except Exception:
        return None


def lookup_hf_org(name: str) -> Optional[str]:
    """Hugging Face organisation for a model name or path (network).

    ``Qwen/Qwen4-35B-A3B`` is answered directly; a bare name or local path is
    searched once, most-downloaded first, and followed to its base model."""
    name = (name or "").strip().rstrip("/")
    parts = name.split("/")
    if len(parts) == 2 and all(ORG_RE.match(p) for p in parts) and not name.startswith("/"):
        return parts[0]
    term = parts[-1]
    if not term:
        return None
    orgs = _load_orgs()
    hit = orgs.get(term.lower())
    if hit and (hit.get("org") or time.time() - hit.get("checked", 0) < _MISS_TTL):
        return hit.get("org")
    org = None
    try:
        r = _hf_get("/api/models?search=" + quote(term) + "&sort=downloads&direction=-1&limit=1")
        results = r.json() if r.is_success else []
        if isinstance(results, list) and results and isinstance(results[0], dict):
            repo = results[0].get("id") or results[0].get("modelId")
            if isinstance(repo, str) and "/" in repo:
                org = _base_model_org(repo) or repo.split("/")[0]
    except Exception as e:
        logger.debug("HF search for %s failed: %s", term, e)
    with _lock:
        orgs[term.lower()] = {"org": org, "checked": time.time()}
    _save_orgs()
    return org


def avatar_path(org: str) -> Optional[str]:
    if not ORG_RE.match(org or ""):
        return None
    for ext in ("png", "jpg", "webp", "svg"):
        path = os.path.join(AVATAR_DIR, f"{org}.{ext}")
        if os.path.isfile(path):
            return path
    return None


_IMAGE_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg"}


def fetch_avatar(org: str) -> Optional[str]:
    """Download the HF profile picture of ``org`` once; returns its path."""
    if not ORG_RE.match(org or ""):
        return None
    existing = avatar_path(org)
    if existing:
        return existing
    for kind in ("organizations", "users"):
        try:
            r = _hf_get(f"/api/{kind}/{quote(org)}/avatar")
            if not r.is_success:
                continue
            url = (r.json() or {}).get("avatarUrl")
            host = (urlparse(url or "").hostname or "").lower()
            if not url or not url.startswith("https://") or not host.endswith("huggingface.co"):
                continue
            img = httpx.get(url, timeout=8.0, follow_redirects=False)
            ctype = (img.headers.get("content-type") or "").split(";")[0].strip()
            ext = _IMAGE_EXT.get(ctype)
            if not img.is_success or not ext or len(img.content) > _MAX_IMAGE_BYTES:
                continue
            os.makedirs(AVATAR_DIR, exist_ok=True)
            path = os.path.join(AVATAR_DIR, f"{org}.{ext}")
            with open(path, "wb") as fh:
                fh.write(img.content)
            return path
        except Exception as e:
            logger.debug("avatar for %s failed: %s", org, e)
    return None


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------

_resolved: Dict[tuple, tuple] = {}  # (chat_url, model) -> (time, icon|None)
_RESOLVED_TTL = 3600


def _pinned_icon(pinned: Optional[str]) -> Optional[Dict[str, str]]:
    if not pinned:
        return None
    if pinned.startswith("upload:"):
        name = pinned[len("upload:") :]
        if UPLOAD_NAME_RE.match(name) and os.path.isfile(os.path.join(UPLOAD_DIR, name)):
            return {"kind": "image", "url": f"/api/model-icons/upload/{name}"}
        return None
    if pinned == "none":
        return {"kind": "none"}
    return _mask(pinned) if pinned in available_keys() else None


def _resolve_slow(chat_url: str, model: str) -> Optional[Dict[str, str]]:
    """Everything that may touch the network: vLLM's ``root``, Hugging Face."""
    names = [model]
    try:
        from src.model_capabilities import is_self_hosted, served_model_entry

        if is_self_hosted(chat_url):
            entry = served_model_entry(chat_url, model) or {}
            root = entry.get("root")
            if isinstance(root, str) and root and root != model:
                names.append(root)
    except Exception:
        pass
    for n in names[1:]:
        key = _first_available(name_keys(n))
        if key:
            return _mask(key)
    for n in names[::-1]:
        org = lookup_hf_org(n)
        if not org:
            continue
        key = _first_available(org_keys(org))
        if key:
            return _mask(key)
        if fetch_avatar(org):
            return {"kind": "image", "url": f"/api/model-icons/avatar/{org}"}
    return None


def _resolve_in_background(chat_url: str, model: str) -> None:
    key = (chat_url, model)
    with _lock:
        if key in _pending:
            return
        _pending.add(key)

    def run() -> None:
        try:
            icon = _resolve_slow(chat_url, model)
            if icon is None:
                hosted = _first_available(host_keys(chat_url))
                icon = _mask(hosted) if hosted else None
            with _lock:
                _resolved[key] = (time.time(), icon)
            logger.info("[model-icon] %s @ %s → %s", model, chat_url, icon and icon.get("url"))
        except Exception as e:
            logger.debug("icon lookup for %s failed: %s", model, e)
        finally:
            with _lock:
                _pending.discard(key)

    threading.Thread(target=run, name="model-icon", daemon=True).start()


def icon_for(chat_url: str, model: str, pinned: Optional[str] = None) -> Optional[Dict[str, str]]:
    """The icon for a model, without waiting on the network.

    ``{"kind": "mask", "key", "url"}`` for a one-colour brand icon,
    ``{"kind": "image", "url"}`` for a picture, ``{"kind": "none"}`` when the
    admin chose no icon, ``None`` while nothing is known (neutral icon)."""
    icon = _pinned_icon(pinned)
    if icon:
        return icon
    # Openrouter-style ids carry the publisher: anthropic/claude-sonnet-4.
    prefix = model.split("/")[0] if "/" in model and not model.startswith("/") else ""
    key = _first_available(name_keys(model), org_keys(prefix))
    if key:
        return _mask(key)
    with _lock:
        hit = _resolved.get((chat_url, model))
    if hit and time.time() - hit[0] < _RESOLVED_TTL:
        return hit[1]
    _resolve_in_background(chat_url, model)
    hosted = _first_available(host_keys(chat_url))
    return _mask(hosted) if hosted else None


def save_upload(data: bytes, content_type: str) -> str:
    """Store an uploaded icon; returns the value to pin (``upload:<name>``)."""
    import uuid

    ctype = (content_type or "").split(";")[0].strip().lower()
    ext = _IMAGE_EXT.get(ctype)
    if not ext:
        raise ValueError("PNG, JPEG, WebP or SVG only")
    if not data or len(data) > _MAX_IMAGE_BYTES:
        raise ValueError("at most 256 KB")
    if ext == "svg":
        text = data.decode("utf-8", errors="replace").lower()
        # Rendered through <img>/CSS mask, so scripts can't run anyway; refuse
        # them outright so the file never carries active content.
        if "<script" in text or "javascript:" in text or re.search(r"\son[a-z]+\s*=", text):
            raise ValueError("SVG with scripts or event handlers")
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    name = f"{uuid.uuid4().hex}.{ext}"
    with open(os.path.join(UPLOAD_DIR, name), "wb") as fh:
        fh.write(data)
    return "upload:" + name


def media_type(path: str) -> str:
    ext = path.rsplit(".", 1)[-1].lower()
    return {
        "png": "image/png",
        "jpg": "image/jpeg",
        "webp": "image/webp",
        "svg": "image/svg+xml",
    }.get(ext, "application/octet-stream")
