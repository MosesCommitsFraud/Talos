"""Live view of every model server Talos uses.

Which servers to watch is worked out, not configured: the enabled model
endpoints on private hosts, the RAG endpoints (embedding, reranker, VLM, ASR)
and any extra URLs the admin entered. For each server Talos reads
``<root>/metrics`` and keeps the servers that answer with vLLM metrics.

A background task scrapes every ``INTERVAL`` seconds while somebody has the
monitoring page open and stops on its own two minutes after the last request,
so an idle Talos does not poll anything. The last ``HISTORY_POINTS`` points
per server stay in memory for the live charts.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections import deque
from typing import Any, Deque, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import httpx

from src.monitoring import hub, vllm_stats
from src.monitoring.prom_text import MetricSet, parse

logger = logging.getLogger(__name__)

INTERVAL = 2.0  # default scrape interval while a page is open
MIN_INTERVAL = 1.0  # fastest a page may ask for ("live")
MAX_INTERVAL = 60.0
KEEP_SECONDS = 15 * 60  # chart points kept per server
WINDOW_SECONDS = 60.0  # percentiles are taken over this sliding window
IDLE_STOP = 120.0
_WANT_TTL = 30.0  # an interval request counts this long after its last renewal
TARGETS_TTL = 60.0
NO_METRICS_RETRY = 300.0

# Settings prefix -> role label shown on the page.
_ROLE_SETTINGS = (
    ("default", "main"),
    ("utility", "utility"),
    ("task", "task"),
    ("research", "research"),
    ("subagent", "subagent"),
    ("speech", "asr"),
)
# RAG config key / env var -> role label.
_RAG_ROLES = (
    ("embedding_url", "EMBEDDING_URL", "embedding"),
    ("rerank_url", "RERANK_URL", "reranker"),
    ("vlm_url", "VLM_URL", "vlm"),
    ("video_asr_url", "VIDEO_ASR_URL", "asr"),
)


def server_root(url: str) -> Optional[str]:
    """``http://host:8000/v1/chat/completions`` -> ``http://host:8000``."""
    try:
        p = urlparse((url or "").strip())
    except Exception:
        return None
    if p.scheme not in ("http", "https") or not p.netloc:
        return None
    return f"{p.scheme}://{p.netloc}"


def _is_local(url: str) -> bool:
    try:
        from routes.model_routes import _is_local_endpoint_url

        return _is_local_endpoint_url(url)
    except Exception:
        return True


class _Target:
    def __init__(self, root: str):
        self.root = root
        self.labels: List[str] = []  # endpoint names
        self.roles: Dict[str, List[str]] = {}  # role -> model names ("" = whole server)
        self.sources: List[str] = []
        self.status = "unknown"  # ok | down | no_metrics | unknown
        self.error: Optional[str] = None
        self.last_raw: Optional[Dict[str, Any]] = None
        self.last_at: Optional[float] = None
        self.last_ok: Optional[float] = None
        self.next_probe = 0.0
        self.points: Deque[Dict[str, Any]] = deque(maxlen=int(KEEP_SECONDS / MIN_INTERVAL) + 10)
        # Raw scrapes of the last ~90 s, for percentiles over a window.
        self.raws: Deque[Tuple[float, Dict[str, Any]]] = deque()

    def add_role(self, role: str, model: str = "") -> None:
        models = self.roles.setdefault(role, [])
        if model not in models:
            models.append(model)


class Collector:
    def __init__(self) -> None:
        self.targets: Dict[str, _Target] = {}
        self._targets_at = 0.0
        self._task: Optional[asyncio.Task] = None
        self._last_wanted = 0.0
        self._client: Optional[httpx.AsyncClient] = None
        self._wants: Dict[str, Tuple[float, float]] = {}  # viewer -> (interval, renewed at)
        self.last_tick: Optional[float] = None

    @property
    def interval(self) -> float:
        """The fastest interval any open page asked for in the last 30 s."""
        now = time.time()
        for key in [k for k, (_, at) in self._wants.items() if now - at > _WANT_TTL]:
            self._wants.pop(key, None)
        if not self._wants:
            return INTERVAL
        return max(MIN_INTERVAL, min(i for i, _ in self._wants.values()))

    def want_interval(self, viewer: str, seconds: float) -> None:
        seconds = max(MIN_INTERVAL, min(MAX_INTERVAL, float(seconds or INTERVAL)))
        self._wants[viewer] = (seconds, time.time())

    def drop_viewer(self, viewer: str) -> None:
        self._wants.pop(viewer, None)

    # ── target discovery ──────────────────────────────────────────────────

    def _discover(self) -> Dict[str, Dict[str, Any]]:
        """root -> {labels, roles, sources} from endpoints, RAG and settings."""
        found: Dict[str, Dict[str, Any]] = {}

        def add(url: str, source: str, label: str = "", role: str = "", model: str = ""):
            root = server_root(url)
            if not root:
                return
            slot = found.setdefault(root, {"labels": [], "roles": {}, "sources": []})
            if label and label not in slot["labels"]:
                slot["labels"].append(label)
            if source not in slot["sources"]:
                slot["sources"].append(source)
            if role:
                models = slot["roles"].setdefault(role, [])
                if model not in models:
                    models.append(model)

        try:
            from src.settings import load_settings

            settings = load_settings() or {}
        except Exception:
            settings = {}

        endpoints: Dict[str, Tuple[str, str]] = {}
        try:
            from core.database import ModelEndpoint, SessionLocal

            with SessionLocal() as db:
                for ep in db.query(ModelEndpoint).all():
                    if not ep.is_enabled or not ep.base_url:
                        continue
                    if (ep.model_type or "llm") == "image":
                        continue
                    if not _is_local(ep.base_url):
                        continue
                    endpoints[ep.id] = (ep.base_url, ep.name or "")
                    add(ep.base_url, "endpoint", ep.name or "")
        except Exception as exc:
            logger.debug("monitoring: endpoints not readable: %s", exc)

        for prefix, role in _ROLE_SETTINGS:
            ep_id = settings.get(f"{prefix}_endpoint_id") or ""
            if ep_id in endpoints:
                url, name = endpoints[ep_id]
                add(url, "endpoint", name, role, str(settings.get(f"{prefix}_model") or ""))

        rag = settings.get("rag_pipeline") if isinstance(settings.get("rag_pipeline"), dict) else {}
        for key, env, role in _RAG_ROLES:
            url = str(rag.get(key) or os.getenv(env) or "").strip()
            if url and _is_local(url):
                add(url, "rag", "", role)

        for url in str(settings.get("monitoring_extra_targets") or "").split(","):
            if url.strip():
                add(url.strip(), "manual")
        return found

    def _refresh_targets(self, force: bool = False) -> None:
        now = time.time()
        if not force and now - self._targets_at < TARGETS_TTL and self.targets:
            return
        self._targets_at = now
        found = self._discover()
        for root in list(self.targets):
            if root not in found:
                self.targets.pop(root)
        for root, info in found.items():
            t = self.targets.get(root) or _Target(root)
            t.labels = info["labels"]
            t.roles = info["roles"]
            t.sources = info["sources"]
            self.targets[root] = t

    # ── scraping ──────────────────────────────────────────────────────────

    async def _scrape(self, t: _Target, now: float) -> None:
        if t.status == "no_metrics" and now < t.next_probe:
            return
        assert self._client is not None
        try:
            resp = await self._client.get(f"{t.root}/metrics")
        except Exception as exc:
            t.status, t.error = "down", type(exc).__name__
            t.last_raw = None
            t.points.append({"t": now, "up": False})
            return
        if resp.status_code != 200:
            t.status, t.error = "no_metrics", f"HTTP {resp.status_code}"
            t.next_probe = now + NO_METRICS_RETRY
            return
        ms = MetricSet(parse(resp.text))
        if not vllm_stats.is_vllm(ms):
            t.status, t.error = "no_metrics", "keine vLLM-Metriken"
            t.next_probe = now + NO_METRICS_RETRY
            return
        raw = vllm_stats.read_raw(ms)
        dt = (now - t.last_at) if t.last_at and t.last_raw else 0.0
        point = vllm_stats.derive(raw, t.last_raw, dt)
        # Percentiles over the last minute: the oldest kept scrape that is
        # still inside the window (or the oldest one while it fills up).
        while t.raws and now - t.raws[0][0] > WINDOW_SECONDS + 30:
            t.raws.popleft()
        old = next((r for at, r in t.raws if now - at <= WINDOW_SECONDS), None)
        if old is None and t.raws:
            old = t.raws[-1][1]
        point.update(vllm_stats.window_stats(raw, old))
        t.raws.append((now, raw))
        point["t"] = now
        point["up"] = True
        t.points.append(point)
        while t.points and now - t.points[0]["t"] > KEEP_SECONDS:
            t.points.popleft()
        t.last_raw, t.last_at, t.last_ok = raw, now, now
        t.status, t.error = "ok", None

    async def tick(self) -> None:
        self._refresh_targets()
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(3.0, connect=1.5))
        now = time.time()
        await asyncio.gather(
            *(self._scrape(t, now) for t in list(self.targets.values())), return_exceptions=True
        )
        self.last_tick = now
        hub.publish("metrics")

    async def _loop(self) -> None:
        try:
            while time.time() - self._last_wanted < IDLE_STOP:
                started = time.time()
                try:
                    await self.tick()
                except Exception as exc:  # never let the loop die on one bad scrape
                    logger.warning("monitoring tick failed: %s", exc)
                await asyncio.sleep(max(0.2, self.interval - (time.time() - started)))
        finally:
            if self._client is not None:
                await self._client.aclose()
                self._client = None
            self._task = None

    async def wanted(self) -> None:
        """Called by every monitoring request: keeps the scraper running and
        makes sure there is data before the first answer goes out."""
        self._last_wanted = time.time()
        if self._task is None or self._task.done():
            await self.tick()
            self._task = asyncio.create_task(self._loop())

    def refresh_now(self) -> None:
        self._refresh_targets(force=True)
        for t in self.targets.values():
            t.next_probe = 0.0

    # ── output ────────────────────────────────────────────────────────────

    def snapshot(self, *, since: Optional[float] = None) -> List[Dict[str, Any]]:
        """Every server with its newest numbers and the chart points after
        ``since`` (all kept points when ``since`` is None)."""
        servers = []
        seen: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
        for t in self.targets.values():
            raw = t.last_raw or {}
            row = {
                "id": t.root,
                "root": t.root,
                "labels": t.labels,
                "roles": t.roles,
                "sources": t.sources,
                "status": t.status,
                "error": t.error,
                "last_ok": t.last_ok,
                "model_name": raw.get("model_name"),
                "sleep_state": raw.get("sleep_state"),
                "kv_cache_tokens": raw.get("kv_cache_tokens"),
                "kv_cache_bytes": raw.get("kv_cache_bytes"),
                "gpu_memory_utilization": raw.get("gpu_memory_utilization"),
                "now": dict(t.points[-1]) if t.points else None,
                "totals": vllm_stats.totals(raw) if raw else None,
                "aliases": [],
            }
            row["points"] = [p for p in t.points if since is None or p["t"] > since]
            # The same server can be reached under two names (its LAN address
            # and host.docker.internal). Identical counters give it away.
            if raw:
                key = (
                    raw.get("model_name"),
                    raw.get("gen_tokens"),
                    raw.get("prompt_tokens"),
                    raw.get("kv_cache_tokens"),
                )
                twin = seen.get(key)
                if twin is not None:
                    twin["aliases"].append(t.root)
                    for label in t.labels:
                        if label not in twin["labels"]:
                            twin["labels"].append(label)
                    for role, models in t.roles.items():
                        dest = twin["roles"].setdefault(role, [])
                        dest.extend(m for m in models if m not in dest)
                    continue
                seen[key] = row
            servers.append(row)
        order = {
            "main": 0,
            "utility": 1,
            "task": 2,
            "research": 3,
            "subagent": 4,
            "vlm": 5,
            "embedding": 6,
            "reranker": 7,
            "asr": 8,
        }
        status_rank = {"ok": 0, "down": 1, "unknown": 2, "no_metrics": 3}

        def rank(row: Dict[str, Any]) -> Tuple[int, int, str]:
            roles = [order.get(r, 9) for r in row["roles"]] or [10]
            return (status_rank.get(row["status"], 4), min(roles), row["root"])

        servers.sort(key=rank)
        return servers


collector = Collector()
