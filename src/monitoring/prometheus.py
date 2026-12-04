"""History from a Prometheus server that scrapes the vLLM servers.

The live view reads ``/metrics`` of each model server itself; Prometheus adds
history (hours to days) for the servers it scrapes. Its URL comes from the
admin setting ``monitoring_prometheus_url``; when that is empty, Talos looks
for a Prometheus on port 9090 of the hosts its model endpoints run on.
"""

from __future__ import annotations

import logging
import math
import time
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

# Range name -> (seconds, step seconds). Steps keep every series under ~400 points.
RANGES = {
    "1h": (3600, 15),
    "6h": (6 * 3600, 60),
    "24h": (24 * 3600, 240),
    "7d": (7 * 86400, 1800),
}

# Series shown in the history charts. ``{w}`` is the rate window, which is
# at least 4 steps so a sparse scrape interval still yields values.
QUERIES = {
    "gen_tps": "sum by (model_name) (rate(vllm:generation_tokens_total[{w}]))",
    "prompt_tps": "sum by (model_name) (rate(vllm:prompt_tokens_total[{w}]))",
    "running": "sum by (model_name) (max_over_time(vllm:num_requests_running[{w}]))",
    "waiting": "sum by (model_name) (max_over_time(vllm:num_requests_waiting[{w}]))",
    "kv_usage": "max by (model_name) (max_over_time(vllm:kv_cache_usage_perc[{w}]))",
    "req_per_min": "60 * sum by (model_name) (rate(vllm:request_success_total[{w}]))",
    "ttft": (
        "sum by (model_name) (rate(vllm:time_to_first_token_seconds_sum[{w}]))"
        " / sum by (model_name) (rate(vllm:time_to_first_token_seconds_count[{w}]))"
    ),
}

_detect_cache: Dict[str, Any] = {"at": 0.0, "url": None, "hosts": ()}
_DETECT_TTL = 300.0


async def _is_prometheus(client: httpx.AsyncClient, base: str) -> bool:
    try:
        resp = await client.get(f"{base}/api/v1/status/buildinfo")
        return resp.status_code == 200 and resp.json().get("status") == "success"
    except Exception:
        return False


async def detect(endpoint_urls: Iterable[str]) -> Optional[str]:
    """Find a Prometheus on :9090 of the model hosts. Cached for 5 minutes."""
    hosts: List[str] = []
    for url in endpoint_urls:
        host = urlparse(url).hostname
        if host and host not in hosts:
            hosts.append(host)
    key = tuple(hosts)
    now = time.time()
    if _detect_cache["hosts"] == key and now - _detect_cache["at"] < _DETECT_TTL:
        return _detect_cache["url"]
    found: Optional[str] = None
    candidates = [f"http://{h}:9090" for h in hosts] + ["http://prometheus:9090"]
    async with httpx.AsyncClient(timeout=1.5) as client:
        for base in candidates:
            if await _is_prometheus(client, base):
                found = base
                break
    _detect_cache.update(at=now, url=found, hosts=key)
    return found


def _clean(val: str) -> Optional[float]:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


async def targets(base: str) -> List[Dict[str, Any]]:
    """Active scrape targets with job, URL and health."""
    async with httpx.AsyncClient(timeout=5.0) as client:
        resp = await client.get(f"{base}/api/v1/targets", params={"state": "active"})
        resp.raise_for_status()
        data = resp.json().get("data") or {}
    out = []
    for t in data.get("activeTargets") or []:
        labels = t.get("labels") or {}
        out.append(
            {
                "job": labels.get("job"),
                "instance": labels.get("instance"),
                "url": t.get("scrapeUrl"),
                "health": t.get("health"),
                "last_error": t.get("lastError") or None,
            }
        )
    return out


async def history(base: str, range_name: str) -> Dict[str, Any]:
    """Every series of ``QUERIES`` over ``range_name``, keyed by model name."""
    if range_name not in RANGES:
        raise ValueError(f"unknown range {range_name}")
    span, step = RANGES[range_name]
    end = time.time()
    start = end - span
    window = f"{max(step * 4, 60)}s"
    series: Dict[str, Dict[str, List[List[float]]]] = {}
    errors: Dict[str, str] = {}
    async with httpx.AsyncClient(timeout=20.0) as client:
        for key, template in QUERIES.items():
            query = template.replace("{w}", window)
            try:
                resp = await client.get(
                    f"{base}/api/v1/query_range",
                    params={
                        "query": query,
                        "start": f"{start:.0f}",
                        "end": f"{end:.0f}",
                        "step": str(step),
                    },
                )
                resp.raise_for_status()
                result = (resp.json().get("data") or {}).get("result") or []
            except Exception as exc:  # one broken query must not hide the rest
                errors[key] = str(exc)[:200]
                continue
            per_model: Dict[str, List[List[float]]] = {}
            for row in result:
                name = (row.get("metric") or {}).get("model_name") or "?"
                pts = []
                for ts, val in row.get("values") or []:
                    num = _clean(val)
                    if num is not None:
                        pts.append([float(ts), num])
                per_model[name] = pts
            series[key] = per_model
    return {
        "range": range_name,
        "step": step,
        "start": start,
        "end": end,
        "series": series,
        "errors": errors,
    }
