"""History from a Prometheus server that scrapes the vLLM servers.

The live view reads ``/metrics`` of each model server itself; Prometheus adds
history (hours to days) for the servers it scrapes. Its URL comes from the
admin setting ``monitoring_prometheus_url``; when that is empty, Talos looks
for a Prometheus on port 9090 of the hosts its model endpoints run on.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

# Range name -> seconds. The step follows the span (about 300 points per
# series, never finer than the 15 s scrape interval), so zooming into a range
# fetches it again at a finer resolution.
RANGES = {"1h": 3600, "6h": 6 * 3600, "24h": 24 * 3600, "7d": 7 * 86400}
MAX_SPAN = 15 * 86400  # Prometheus keeps 15 days by default
_TARGET_POINTS = 300
_MIN_STEP = 15


def _q(metric: str, q: float) -> str:
    return f"histogram_quantile({q}, sum by (le, model_name) (rate(vllm:{metric}_bucket[{{w}}])))"


def _avg(metric: str) -> str:
    return (
        f"sum by (model_name) (rate(vllm:{metric}_sum[{{w}}]))"
        f" / sum by (model_name) (rate(vllm:{metric}_count[{{w}}]))"
    )


def _per_min(reasons: str) -> str:
    return (
        "60 * sum by (model_name) (rate(vllm:request_success_total"
        f'{{finished_reason=~"{reasons}"}}[{{w}}]))'
    )


# Series of the history charts, keyed like the live points so both views
# share one list of metrics. ``{w}`` is the rate window.
QUERIES = {
    "gen_tps": "sum by (model_name) (rate(vllm:generation_tokens_total[{w}]))",
    "prompt_tps": "sum by (model_name) (rate(vllm:prompt_tokens_total[{w}]))",
    "cached_tps": "sum by (model_name) (rate(vllm:prompt_tokens_cached_total[{w}]))",
    "running": "sum by (model_name) (max_over_time(vllm:num_requests_running[{w}]))",
    "waiting": "sum by (model_name) (max_over_time(vllm:num_requests_waiting[{w}]))",
    "kv_usage": "max by (model_name) (max_over_time(vllm:kv_cache_usage_perc[{w}]))",
    "req_per_min": "60 * sum by (model_name) (rate(vllm:request_success_total[{w}]))",
    "fin_stop": _per_min("stop"),
    "fin_length": _per_min("length|repetition"),
    "fin_error": _per_min("error|abort"),
    "preempt_per_min": "60 * sum by (model_name) (rate(vllm:num_preemptions_total[{w}]))",
    "cache_hit_rate": (
        "sum by (model_name) (rate(vllm:prefix_cache_hits_total[{w}]))"
        " / sum by (model_name) (rate(vllm:prefix_cache_queries_total[{w}]))"
    ),
    "spec_accept": (
        "sum by (model_name) (rate(vllm:spec_decode_num_accepted_tokens_total[{w}]))"
        " / sum by (model_name) (rate(vllm:spec_decode_num_draft_tokens_total[{w}]))"
    ),
    "ttft": _avg("time_to_first_token_seconds"),
    "ttft_p50": _q("time_to_first_token_seconds", 0.5),
    "ttft_p95": _q("time_to_first_token_seconds", 0.95),
    "e2e": _avg("e2e_request_latency_seconds"),
    "e2e_p50": _q("e2e_request_latency_seconds", 0.5),
    "e2e_p95": _q("e2e_request_latency_seconds", 0.95),
    "queue": _avg("request_queue_time_seconds"),
    "queue_p95": _q("request_queue_time_seconds", 0.95),
    "itl": _avg("inter_token_latency_seconds"),
    "itl_p95": _q("inter_token_latency_seconds", 0.95),
    "prefill": _avg("request_prefill_time_seconds"),
    "prefill_p95": _q("request_prefill_time_seconds", 0.95),
    "decode": _avg("request_decode_time_seconds"),
    "prompt_len_p50": _q("request_prompt_tokens", 0.5),
    "prompt_len_p95": _q("request_prompt_tokens", 0.95),
    "gen_len_p50": _q("request_generation_tokens", 0.5),
    "gen_len_p95": _q("request_generation_tokens", 0.95),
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


def step_for(span: float) -> int:
    """Seconds between points for a span: about 300 points, at least 15 s,
    rounded to a whole multiple of 15 s so neighbouring zooms line up."""
    raw = max(_MIN_STEP, span / _TARGET_POINTS)
    return int(math.ceil(raw / _MIN_STEP) * _MIN_STEP)


async def _range_query(
    client: httpx.AsyncClient, base: str, query: str, start: float, end: float, step: int
) -> List[Dict[str, Any]]:
    resp = await client.get(
        f"{base}/api/v1/query_range",
        params={"query": query, "start": f"{start:.0f}", "end": f"{end:.0f}", "step": str(step)},
    )
    resp.raise_for_status()
    return (resp.json().get("data") or {}).get("result") or []


async def history(base: str, start: float, end: float) -> Dict[str, Any]:
    """Every series of ``QUERIES`` between ``start`` and ``end`` (Unix
    seconds), keyed by metric, then model name."""
    end = min(end, time.time())
    start = max(start, end - MAX_SPAN)
    if end - start < 60:
        start = end - 60
    step = step_for(end - start)
    window = f"{max(step * 4, 60)}s"
    series: Dict[str, Dict[str, List[List[float]]]] = {}
    errors: Dict[str, str] = {}
    async with httpx.AsyncClient(timeout=20.0) as client:
        keys = list(QUERIES)
        results = await asyncio.gather(
            *(
                _range_query(client, base, QUERIES[k].replace("{w}", window), start, end, step)
                for k in keys
            ),
            return_exceptions=True,
        )
    for key, result in zip(keys, results):
        if isinstance(result, BaseException):  # one broken query must not hide the rest
            errors[key] = str(result)[:200]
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
        "step": step,
        "start": start,
        "end": end,
        "series": series,
        "errors": errors,
    }
