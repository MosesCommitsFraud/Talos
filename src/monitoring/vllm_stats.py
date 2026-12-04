"""Turn two consecutive vLLM scrapes into the numbers the monitoring page shows.

Gauges (running, waiting, KV cache) are read as they are. Counters (tokens,
finished requests, cache hits) are turned into rates over the time between
the two scrapes. A counter that went down means the server restarted; the
rate is then left out for that step instead of showing a negative spike.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

from src.monitoring.prom_text import MetricSet

# Counters read per scrape; summed over every label combination.
_COUNTERS = {
    "gen_tokens": "vllm:generation_tokens_total",
    "prompt_tokens": "vllm:prompt_tokens_total",
    "cache_hits": "vllm:prefix_cache_hits_total",
    "cache_queries": "vllm:prefix_cache_queries_total",
    "preemptions": "vllm:num_preemptions_total",
    "ttft_sum": "vllm:time_to_first_token_seconds_sum",
    "ttft_count": "vllm:time_to_first_token_seconds_count",
    "itl_sum": "vllm:inter_token_latency_seconds_sum",
    "itl_count": "vllm:inter_token_latency_seconds_count",
    "e2e_sum": "vllm:e2e_request_latency_seconds_sum",
    "e2e_count": "vllm:e2e_request_latency_seconds_count",
    "queue_sum": "vllm:request_queue_time_seconds_sum",
    "queue_count": "vllm:request_queue_time_seconds_count",
    "spec_draft": "vllm:spec_decode_num_draft_tokens_total",
    "spec_accepted": "vllm:spec_decode_num_accepted_tokens_total",
    "cached_tokens": "vllm:prompt_tokens_cached_total",
    "prefill_sum": "vllm:request_prefill_time_seconds_sum",
    "prefill_count": "vllm:request_prefill_time_seconds_count",
    "decode_sum": "vllm:request_decode_time_seconds_sum",
    "decode_count": "vllm:request_decode_time_seconds_count",
}

# Histograms kept per scrape, for percentiles over a sliding window.
HISTOGRAMS = {
    "ttft": "vllm:time_to_first_token_seconds_bucket",
    "e2e": "vllm:e2e_request_latency_seconds_bucket",
    "queue": "vllm:request_queue_time_seconds_bucket",
    "itl": "vllm:inter_token_latency_seconds_bucket",
    "prefill": "vllm:request_prefill_time_seconds_bucket",
    "prompt_len": "vllm:request_prompt_tokens_bucket",
    "gen_len": "vllm:request_generation_tokens_bucket",
}

# Older vLLM versions (before ~0.9) named some metrics differently.
_FALLBACKS = {
    "vllm:kv_cache_usage_perc": "vllm:gpu_cache_usage_perc",
    "vllm:prefix_cache_hits_total": "vllm:gpu_prefix_cache_hits_total",
    "vllm:prefix_cache_queries_total": "vllm:gpu_prefix_cache_queries_total",
}


def _get(ms: MetricSet, name: str) -> Optional[float]:
    val = ms.total(name)
    if val is None and name in _FALLBACKS:
        val = ms.total(_FALLBACKS[name])
    return val


def is_vllm(ms: MetricSet) -> bool:
    return any(n.startswith("vllm:") for n in ms.names())


def read_raw(ms: MetricSet) -> Dict[str, Any]:
    """Pull the values of one scrape into a flat dict."""
    raw: Dict[str, Any] = {key: _get(ms, name) for key, name in _COUNTERS.items()}
    raw["running"] = _get(ms, "vllm:num_requests_running")
    raw["waiting"] = _get(ms, "vllm:num_requests_waiting")
    raw["kv_usage"] = _get(ms, "vllm:kv_cache_usage_perc")
    raw["finished"] = ms.by_label("vllm:request_success_total", "finished_reason")
    raw["hist"] = {key: _buckets(ms, name) for key, name in HISTOGRAMS.items()}
    names = ms.label_values("vllm:num_requests_running", "model_name")
    raw["model_name"] = names[0] if names else None
    sleep = {k: v for k, v in ms.by_label("vllm:engine_sleep_state", "sleep_state").items() if v}
    raw["sleep_state"] = next(iter(sleep), None)
    info = ms.series("vllm:cache_config_info")
    if info:
        labels = info[0][0]
        raw["kv_cache_tokens"] = _num(labels.get("kv_cache_size_tokens"))
        raw["kv_cache_bytes"] = _num(labels.get("kv_cache_memory_bytes"))
        raw["gpu_memory_utilization"] = _num(labels.get("gpu_memory_utilization"))
        raw["prefix_caching"] = labels.get("enable_prefix_caching") == "True"
    return raw


def _buckets(ms: MetricSet, name: str) -> List[Tuple[float, float]]:
    """Cumulative histogram buckets ``[(upper bound, count)]``, summed over
    engines, sorted by bound; ``+Inf`` last."""
    out: List[Tuple[float, float]] = []
    for le, count in ms.by_label(name, "le").items():
        try:
            out.append((float(le), count))
        except ValueError:
            continue
    out.sort()
    return out


def quantile(q: float, buckets: List[Tuple[float, float]]) -> Optional[float]:
    """Prometheus' ``histogram_quantile`` on cumulative buckets: linear
    interpolation inside the bucket the rank falls into."""
    if not buckets:
        return None
    total = buckets[-1][1]
    if total <= 0:
        return None
    rank = q * total
    prev_le, prev_count = 0.0, 0.0
    for le, count in buckets:
        if count >= rank:
            if math.isinf(le):
                return prev_le
            span = count - prev_count
            if span <= 0:
                return le
            return prev_le + (le - prev_le) * (rank - prev_count) / span
        prev_le, prev_count = le, count
    return prev_le


def bucket_delta(
    cur: List[Tuple[float, float]], old: List[Tuple[float, float]]
) -> Optional[List[Tuple[float, float]]]:
    """Buckets of what happened between two scrapes; None after a restart."""
    before = dict(old)
    out = []
    for le, count in cur:
        d = count - before.get(le, 0.0)
        if d < 0:
            return None
        out.append((le, d))
    return out


def window_stats(cur: Dict[str, Any], old: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Median and 95th percentile of every histogram over the requests that
    finished between ``old`` and ``cur`` (the collector passes a scrape about
    a minute back), plus how many requests that was."""
    out: Dict[str, Any] = {}
    if not old:
        return out
    for key in HISTOGRAMS:
        delta = bucket_delta(
            (cur.get("hist") or {}).get(key) or [], (old.get("hist") or {}).get(key) or []
        )
        if delta is None:
            continue
        out[f"{key}_p50"] = quantile(0.5, delta)
        out[f"{key}_p95"] = quantile(0.95, delta)
        if key == "e2e":
            out["window_requests"] = delta[-1][1] if delta else 0.0
    return out


def _num(val: Optional[str]) -> Optional[float]:
    try:
        out = float(val) if val not in (None, "None", "") else None
    except (TypeError, ValueError):
        return None
    return out if out is not None and math.isfinite(out) else None


def _delta(cur: Dict[str, Any], prev: Dict[str, Any], key: str) -> Optional[float]:
    a, b = cur.get(key), prev.get(key)
    if a is None or b is None:
        return None
    d = a - b
    return d if d >= 0 else None


def _ratio(num: Optional[float], den: Optional[float]) -> Optional[float]:
    if num is None or not den:
        return None
    return num / den


def derive(cur: Dict[str, Any], prev: Optional[Dict[str, Any]], dt: float) -> Dict[str, Any]:
    """Numbers for one point in time: gauges now, rates since ``prev``."""
    point: Dict[str, Any] = {
        "running": cur.get("running"),
        "waiting": cur.get("waiting"),
        "kv_usage": cur.get("kv_usage"),
        "gen_tps": None,
        "prompt_tps": None,
        "req_per_min": None,
        "cache_hit_rate": None,
        "ttft": None,
        "itl": None,
        "e2e": None,
        "queue": None,
        "spec_accept": None,
        "errors": None,
        "cached_tps": None,
        "prefill": None,
        "decode": None,
        "preempt_per_min": None,
        "fin_stop": None,
        "fin_length": None,
        "fin_error": None,
    }
    if not prev or dt <= 0:
        return point
    gen = _delta(cur, prev, "gen_tokens")
    prompt = _delta(cur, prev, "prompt_tokens")
    point["gen_tps"] = gen / dt if gen is not None else None
    point["prompt_tps"] = prompt / dt if prompt is not None else None
    point["cache_hit_rate"] = _ratio(
        _delta(cur, prev, "cache_hits"), _delta(cur, prev, "cache_queries")
    )
    cached = _delta(cur, prev, "cached_tokens")
    point["cached_tps"] = cached / dt if cached is not None else None
    pre = _delta(cur, prev, "preemptions")
    point["preempt_per_min"] = pre * 60.0 / dt if pre is not None else None
    for key in ("ttft", "itl", "e2e", "queue", "prefill", "decode"):
        point[key] = _ratio(_delta(cur, prev, f"{key}_sum"), _delta(cur, prev, f"{key}_count"))
    point["spec_accept"] = _ratio(
        _delta(cur, prev, "spec_accepted"), _delta(cur, prev, "spec_draft")
    )
    fin_now, fin_prev = cur.get("finished") or {}, prev.get("finished") or {}
    done = 0.0
    errors = 0.0
    restarted = False
    for reason, val in fin_now.items():
        d = val - fin_prev.get(reason, 0.0)
        if d < 0:
            restarted = True
            break
        done += d
        if reason in ("error", "abort"):
            errors += d
    if not restarted:
        point["req_per_min"] = done * 60.0 / dt
        point["errors"] = errors

        def per_min(*reasons: str) -> float:
            d = sum(fin_now.get(r, 0.0) - fin_prev.get(r, 0.0) for r in reasons)
            return d * 60.0 / dt

        point["fin_stop"] = per_min("stop")
        point["fin_length"] = per_min("length", "repetition")
        point["fin_error"] = per_min("error", "abort")
    return point


def totals(cur: Dict[str, Any]) -> Dict[str, Any]:
    """Counters since the server started, for the overview cards."""
    fin = cur.get("finished") or {}
    return {
        "requests": sum(fin.values()) if fin else None,
        "finished": fin,
        "gen_tokens": cur.get("gen_tokens"),
        "prompt_tokens": cur.get("prompt_tokens"),
        "preemptions": cur.get("preemptions"),
        "cache_hit_rate": _ratio(cur.get("cache_hits"), cur.get("cache_queries")),
        "ttft_avg": _ratio(cur.get("ttft_sum"), cur.get("ttft_count")),
        "spec_accept": _ratio(cur.get("spec_accepted"), cur.get("spec_draft")),
    }
