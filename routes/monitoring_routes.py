# routes/monitoring_routes.py
"""Live monitoring of the model servers. Admins only.

/api/admin/monitoring/live              vLLM numbers of every model server, the
                                        model calls Talos has running and who
                                        they are for (polled every 2 s)
/api/admin/monitoring/history           Prometheus history (1h/6h/24h/7d)
/api/admin/monitoring/containers        containers the Docker proxy can see
/api/admin/monitoring/logs/{container}  log tail of one container
/api/admin/monitoring/refresh           look for model servers again
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request

from core.middleware import require_admin
from src.monitoring import docker_logs, inflight, prometheus
from src.monitoring.collector import collector

logger = logging.getLogger(__name__)


async def _prometheus_url() -> Dict[str, Optional[str]]:
    from src.settings import get_setting

    manual = str(get_setting("monitoring_prometheus_url", "") or "").strip().rstrip("/")
    if manual:
        return {"url": manual, "source": "setting"}
    roots = [t.root for t in collector.targets.values()]
    found = await prometheus.detect(roots)
    return {"url": found, "source": "detected" if found else None}


def setup_monitoring_routes() -> APIRouter:
    router = APIRouter(prefix="/api/admin/monitoring", tags=["monitoring"])

    @router.get("/live")
    async def live(request: Request, since: Optional[float] = None) -> Dict[str, Any]:
        require_admin(request)
        await collector.wanted()
        prom = await _prometheus_url()
        return {
            "now": time.time(),
            "interval": 2.0,
            "servers": collector.snapshot(since=since),
            "calls": inflight.active(),
            "users": inflight.by_user(),
            "recent": inflight.recent()[:50],
            "prometheus": prom,
            "docker": {"enabled": docker_logs.enabled()},
        }

    @router.post("/refresh")
    async def refresh(request: Request) -> Dict[str, Any]:
        require_admin(request)
        collector.refresh_now()
        await collector.tick()
        return {"servers": len(collector.targets)}

    @router.get("/history")
    async def history(request: Request, range: str = "1h") -> Dict[str, Any]:
        require_admin(request)
        if range not in prometheus.RANGES:
            raise HTTPException(400, f"range must be one of {', '.join(prometheus.RANGES)}")
        prom = await _prometheus_url()
        if not prom["url"]:
            return {"available": False, "reason": "Kein Prometheus gefunden."}
        try:
            data = await prometheus.history(prom["url"], range)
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
