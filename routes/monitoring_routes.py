# routes/monitoring_routes.py
"""Live monitoring of the model servers. Admins only.

/api/admin/monitoring/stream            Server-Sent Events: a full state first,
                                        then what is new, pushed as soon as a
                                        scrape finishes or a model call starts,
                                        writes its first token or ends
                                        (``interval`` > 0 caps the rate)
/api/admin/monitoring/live              the same state for one request (polling)
/api/admin/monitoring/history           Prometheus history, a named range or
                                        ``start``/``end`` for a zoomed span
/api/admin/monitoring/containers        containers the Docker proxy can see
/api/admin/monitoring/logs/{container}  log tail of one container
/api/admin/monitoring/refresh           look for model servers again
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any, AsyncGenerator, Dict, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from core.middleware import require_admin
from src.monitoring import docker_logs, hub, inflight, prometheus
from src.monitoring.collector import collector

logger = logging.getLogger(__name__)

_HEARTBEAT = 15.0


async def _prometheus_url() -> Dict[str, Optional[str]]:
    from src.settings import get_setting

    manual = str(get_setting("monitoring_prometheus_url", "") or "").strip().rstrip("/")
    if manual:
        return {"url": manual, "source": "setting"}
    roots = [t.root for t in collector.targets.values()]
    found = await prometheus.detect(roots)
    return {"url": found, "source": "detected" if found else None}


async def build_state(
    *, since: Optional[float], calls_since: Optional[float], full: bool = True
) -> Dict[str, Any]:
    """Everything the page shows. ``since`` / ``calls_since`` limit chart
    points and finished calls to what came after them."""
    state: Dict[str, Any] = {
        "now": time.time(),
        "interval": collector.interval,
        "last_tick": collector.last_tick,
        "servers": collector.snapshot(since=since),
        "calls": inflight.active(),
        "users": inflight.by_user(),
        "recent": inflight.recent(since=calls_since),
        "docker": {"enabled": docker_logs.enabled()},
    }
    if full:
        state["prometheus"] = await _prometheus_url()
    return state


def _newest_point(state: Dict[str, Any], prev: Optional[float]) -> Optional[float]:
    top = prev
    for s in state["servers"]:
        for p in s["points"]:
            if top is None or p["t"] > top:
                top = p["t"]
    return top


def setup_monitoring_routes() -> APIRouter:
    router = APIRouter(prefix="/api/admin/monitoring", tags=["monitoring"])

    @router.get("/live")
    async def live(
        request: Request,
        since: Optional[float] = None,
        calls_since: Optional[float] = None,
        interval: Optional[float] = None,
    ) -> Dict[str, Any]:
        require_admin(request)
        if interval:
            collector.want_interval(
                f"poll:{request.client.host if request.client else ''}", interval
            )
        await collector.wanted()
        return await build_state(since=since, calls_since=calls_since)

    @router.get("/stream")
    async def stream(request: Request, interval: float = 0.0) -> StreamingResponse:
        """``interval`` 0 = push every change (scrapes at the fastest rate),
        otherwise send at most once per ``interval`` seconds."""
        require_admin(request)
        interval = max(0.0, min(float(interval or 0.0), 300.0))
        viewer = uuid.uuid4().hex

        async def events() -> AsyncGenerator[str, None]:
            sub = hub.subscribe()
            since: Optional[float] = None
            calls_since: Optional[float] = None
            last_sent = 0.0
            first = True
            try:
                while True:
                    if await request.is_disconnected():
                        break
                    collector.want_interval(viewer, interval or 1.0)
                    await collector.wanted()
                    state = await build_state(since=since, calls_since=calls_since, full=first)
                    state["full"] = first
                    first = False
                    since = _newest_point(state, since)
                    if state["recent"]:
                        calls_since = max(r["ended"] for r in state["recent"])
                    last_sent = time.time()
                    yield f"event: state\ndata: {json.dumps(state, default=str)}\n\n"
                    # Wait for news. A fixed interval still waits for news,
                    # then holds it until the interval is over.
                    while True:
                        kinds = await sub.wait(_HEARTBEAT)
                        if await request.is_disconnected():
                            return
                        if not kinds:
                            yield ": keep-alive\n\n"
                            continue
                        wait = interval - (time.time() - last_sent)
                        if wait > 0:
                            await asyncio.sleep(wait)
                            await sub.wait(0)  # fold what arrived meanwhile
                        break
            finally:
                hub.unsubscribe(sub)
                collector.drop_viewer(viewer)

        return StreamingResponse(
            events(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @router.post("/refresh")
    async def refresh(request: Request) -> Dict[str, Any]:
        require_admin(request)
        collector.refresh_now()
        await collector.tick()
        return {"servers": len(collector.targets)}

    @router.get("/history")
    async def history(
        request: Request,
        range: str = "24h",
        start: Optional[float] = None,
        end: Optional[float] = None,
    ) -> Dict[str, Any]:
        require_admin(request)
        if start is None or end is None:
            if range not in prometheus.RANGES:
                raise HTTPException(400, f"range must be one of {', '.join(prometheus.RANGES)}")
            end = time.time()
            start = end - prometheus.RANGES[range]
        if end <= start:
            raise HTTPException(400, "end must be after start")
        prom = await _prometheus_url()
        if not prom["url"]:
            return {"available": False, "reason": "Kein Prometheus gefunden."}
        try:
            data = await prometheus.history(prom["url"], start, end)
            targets = await prometheus.targets(prom["url"])
        except httpx.HTTPError as exc:
            return {"available": False, "url": prom["url"], "reason": str(exc)[:300]}
        return {
            "available": True,
            "url": prom["url"],
            "source": prom["source"],
            "targets": targets,
            **data,
        }

    @router.get("/containers")
    async def containers(request: Request) -> Dict[str, Any]:
        require_admin(request)
        if not docker_logs.enabled():
            return {"enabled": False, "containers": []}
        try:
            return {"enabled": True, "containers": await docker_logs.list_containers()}
        except httpx.HTTPError as exc:
            return {"enabled": True, "containers": [], "error": str(exc)[:300]}

    @router.get("/logs/{container}")
    async def logs(
        request: Request, container: str, tail: int = 300, since: Optional[float] = None
    ) -> Dict[str, Any]:
        require_admin(request)
        if not docker_logs.enabled():
            raise HTTPException(409, "Container-Logs sind nicht eingerichtet (DOCKER_API_URL).")
        try:
            return await docker_logs.read_logs(container, tail=tail, since=since)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        except LookupError as exc:
            raise HTTPException(404, str(exc))
        except httpx.HTTPError as exc:
            raise HTTPException(502, f"Docker-API: {str(exc)[:200]}")

    return router
