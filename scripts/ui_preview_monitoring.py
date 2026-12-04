"""Mock of /api/admin/monitoring/* for scripts/ui_preview.py.

Standard library only, like the rest of the preview. The numbers follow the
clock: every 2 s each server gets a new point from a random walk, requests
start and finish, and the vLLM log grows, so the live page moves as it would
against real servers.
"""

from __future__ import annotations

import math
import random
import time

BASE = "/api/admin/monitoring"
INTERVAL = 2.0
KEEP = 15 * 60

_rng = random.Random(7)

SERVERS = [
    {
        "root": "http://192.168.10.91:8000",
        "model": "inkling-2-mini",
        "labels": ["Spark vLLM"],
        "roles": {"main": ["inkling-2-mini"]},
        "load": 1.0,
        "kv_tokens": 368003,
        "spec": True,
    },
    {
        "root": "http://192.168.10.91:8005",
        "model": "qwen3-small",
        "labels": ["Spark klein"],
        "roles": {"utility": ["qwen3-small"], "task": ["qwen3-small"]},
        "load": 0.5,
        "kv_tokens": 98304,
        "spec": False,
    },
    {
        "root": "http://192.168.10.91:8002",
        "model": "qwen3-reranker",
        "labels": [],
        "roles": {"reranker": [""]},
        "load": 0.3,
        "kv_tokens": 5456,
        "spec": False,
    },
    {
        "root": "http://192.168.10.91:8001",
        "model": "qwen3-embed",
        "labels": [],
        "roles": {"embedding": [""]},
        "load": 0.2,
        "kv_tokens": 9088,
        "spec": False,
    },
]
DOWN = {"root": "http://192.168.10.91:8003", "roles": {"asr": [""]}}

USERS = ["anna.keller", "jonas", "sam", "m.weber", None]
_state: dict = {
    "t": None,
    "points": {s["root"]: [] for s in SERVERS},
    "totals": {},
    "calls": [],
    "recent": [],
    "next_id": 1,
    "log": [],
}


def _walk(prev: float, lo: float, hi: float, step: float) -> float:
    return max(lo, min(hi, prev + _rng.uniform(-step, step)))


def _advance() -> None:
    now = time.time()
    if _state["t"] is None:
        _state["t"] = now - KEEP
        for s in SERVERS:
            _state["totals"][s["root"]] = {
                "req": 900 * s["load"],
                "gen": 6e5 * s["load"],
                "prompt": 6e7 * s["load"],
                "done": 0.0,
            }
    while _state["t"] + INTERVAL <= now:
        t = _state["t"] + INTERVAL
        _state["t"] = t
        for s in SERVERS:
            pts = _state["points"][s["root"]]
            last = pts[-1] if pts else {"running": 0, "kv_usage": 0.05, "gen_tps": 0.0}
            wave = 0.5 + 0.5 * math.sin(t / 120 + s["load"] * 3)
            running = max(0, round(_walk(last["running"], 0, 6 * s["load"] * wave + 0.4, 1.2)))
            gen = running * _rng.uniform(18, 28) if running else 0.0
            if s["model"] in ("qwen3-reranker", "qwen3-embed"):
                gen = 0.0
            prompt = running * _rng.uniform(300, 1800) * (3 if not gen else 1)
            done = running * _rng.uniform(0.3, 1.2) if running else 0.0
            kv = (
                _walk(last["kv_usage"], 0.0, 0.75, 0.04)
                if running
                else max(0.0, last["kv_usage"] - 0.05)
            )
            tot = _state["totals"][s["root"]]
            tot["gen"] += gen * INTERVAL
            tot["prompt"] += prompt * INTERVAL
            tot["req"] += done / 30
            pts.append(
                {
                    "t": t,
                    "up": True,
                    "running": float(running),
                    "waiting": float(1 if running > 4 else 0),
                    "kv_usage": kv,
                    "gen_tps": gen,
                    "prompt_tps": prompt,
                    "req_per_min": done * 2,
                    "cache_hit_rate": _rng.uniform(0.82, 0.97) if running else None,
                    "ttft": _rng.uniform(0.25, 2.5) if running else None,
                    "itl": _rng.uniform(0.03, 0.06) if gen else None,
                    "e2e": _rng.uniform(4, 40) if running else None,
                    "queue": _rng.uniform(0, 0.4) if running else None,
                    "spec_accept": _rng.uniform(0.25, 0.4) if s["spec"] and gen else None,
                    "errors": 0.0,
                }
            )
            while pts and pts[0]["t"] < now - KEEP:
                pts.pop(0)
            if s["model"] == "inkling-2-mini" and running and _rng.random() < 0.5:
                _state["log"].append(
                    (
                        t,
                        f"(APIServer pid=1) INFO {time.strftime('%m-%d %H:%M:%S', time.localtime(t))} "
                        f"[loggers.py:257] Engine 000: Avg prompt throughput: {prompt:.1f} tokens/s, "
                        f"Avg generation throughput: {gen:.1f} tokens/s, Running: {running} reqs, "
                        f"Waiting: 0 reqs, GPU KV cache usage: {kv * 100:.1f}%, Prefix cache hit rate: 91.2%",
                    )
                )
                _state["log"].append(
                    (
                        t,
                        '(APIServer pid=1) INFO:     172.18.0.5:40122 - "POST /v1/chat/completions HTTP/1.1" 200 OK',
                    )
                )
            if _rng.random() < 0.01:
                _state["log"].append(
                    (
                        t,
                        "(APIServer pid=1) WARNING 12-04 10:12:01 [protocol.py:118] The following fields were present in the request but ignored: {'enable_thinking'}",
                    )
                )
        _calls_step(t)
    _state["log"] = _state["log"][-3000:]


def _calls_step(t: float) -> None:
    for c in list(_state["calls"]):
        if c["phase"] == "waiting" and t - c["started"] > c["ttft"]:
            c["phase"] = "generating"
        if c["phase"] == "generating":
            c["chars"] += int(_rng.uniform(40, 120))
        if t - c["started"] > c["dur"]:
            _state["calls"].remove(c)
            row = _public(c, t)
            row["status"] = "error" if _rng.random() < 0.03 else "done"
            row["ended"] = t
            _state["recent"].insert(0, row)
    _state["recent"] = [r for r in _state["recent"] if r["ended"] > t - KEEP][:200]
    if len(_state["calls"]) < 5 and _rng.random() < 0.25:
        owner = _rng.choice(USERS)
        main = _rng.random() < 0.7
        _state["calls"].append(
            {
                "id": _state["next_id"],
                "owner": owner,
                "anonymous": owner is None and _rng.random() < 0.5,
                "session_id": "s-demo",
                "purpose": "chat" if owner else "system",
                "model": "inkling-2-mini" if main else "qwen3-small",
                "endpoint": "192.168.10.91:8000" if main else "192.168.10.91:8005",
                "kind": "stream" if main else "call",
                "started": t,
                "phase": "waiting",
                "ttft": _rng.uniform(0.4, 6),
                "dur": _rng.uniform(4, 60),
                "chars": 0,
            }
        )
        _state["next_id"] += 1


def _public(c: dict, now: float) -> dict:
    gen_time = now - c["started"] - c["ttft"]
    anon = c["anonymous"]
    return {
        "id": c["id"],
        "owner": None if anon else c["owner"],
        "anonymous": anon,
        "session_id": None if anon else c["session_id"],
        "purpose": c["purpose"],
        "model": c["model"],
        "endpoint": c["endpoint"],
        "kind": c["kind"],
        "started": c["started"],
        "elapsed": now - c["started"],
        "phase": c["phase"],
        "ttft": c["ttft"] if c["phase"] == "generating" else None,
        "chars": c["chars"],
        "chars_per_s": c["chars"] / gen_time
        if c["phase"] == "generating" and gen_time > 0.5
        else None,
        "status": "running",
    }


def _users(calls: list, recent: list) -> list:
    out: dict = {}
    for row, running in [(c, True) for c in calls] + [(r, False) for r in recent]:
        key = "(inkognito)" if row["anonymous"] else (row["owner"] or "(system)")
        s = out.setdefault(
            key, {"user": key, "running": 0, "finished": 0, "errors": 0, "chars": 0, "models": []}
        )
        s["running" if running else "finished"] += 1
        s["chars"] += row["chars"]
        if row.get("status") == "error":
            s["errors"] += 1
        if row["model"] not in s["models"]:
            s["models"].append(row["model"])
    return sorted(out.values(), key=lambda s: (-s["running"], -s["finished"], s["user"]))


def _live(since: float | None) -> dict:
    _advance()
    now = time.time()
    servers = []
    for s in SERVERS:
        pts = _state["points"][s["root"]]
        tot = _state["totals"][s["root"]]
        servers.append(
            {
                "id": s["root"],
                "root": s["root"],
                "labels": s["labels"],
                "roles": s["roles"],
                "sources": ["endpoint" if s["labels"] else "rag"],
                "status": "ok",
                "error": None,
                "last_ok": now,
                "model_name": s["model"],
                "sleep_state": "awake",
                "kv_cache_tokens": s["kv_tokens"],
                "kv_cache_bytes": None,
                "gpu_memory_utilization": 0.5,
                "now": pts[-1] if pts else None,
                "totals": {
                    "requests": tot["req"],
                    "finished": {"stop": tot["req"] * 0.95, "length": tot["req"] * 0.05},
                    "gen_tokens": tot["gen"],
                    "prompt_tokens": tot["prompt"],
                    "preemptions": 0.0,
                    "cache_hit_rate": 0.93,
                    "ttft_avg": 1.2,
                    "spec_accept": 0.31 if s["spec"] else None,
                },
                "aliases": [],
                "points": [p for p in pts if since is None or p["t"] > since],
            }
        )
    servers.append(
        {
            "id": DOWN["root"],
            "root": DOWN["root"],
            "labels": [],
            "roles": DOWN["roles"],
            "sources": ["rag"],
            "status": "down",
            "error": "ConnectTimeout",
            "last_ok": None,
            "model_name": None,
            "sleep_state": None,
            "kv_cache_tokens": None,
            "kv_cache_bytes": None,
            "gpu_memory_utilization": None,
            "now": None,
            "totals": None,
            "aliases": [],
            "points": [],
        }
    )
    calls = [_public(c, now) for c in _state["calls"]]
    return {
        "now": now,
        "interval": INTERVAL,
        "servers": servers,
        "calls": calls,
        "users": _users(calls, _state["recent"]),
        "recent": _state["recent"][:50],
        "prometheus": {"url": "http://192.168.10.91:9090", "source": "detected"},
        "docker": {"enabled": True},
    }


_RANGES = {"1h": (3600, 15), "6h": (21600, 60), "24h": (86400, 240), "7d": (604800, 1800)}


def _history(rng: str) -> dict:
    span, step = _RANGES.get(rng, _RANGES["24h"])
    end = time.time()
    start = end - span
    series: dict = {
        k: {}
        for k in ("gen_tps", "prompt_tps", "running", "waiting", "kv_usage", "req_per_min", "ttft")
    }
    r = random.Random(rng)
    for s in SERVERS[:1] + SERVERS[2:]:  # qwen3-small is not scraped, as on the Spark
        pts: dict = {k: [] for k in series}
        t = start
        while t <= end:
            hour = time.localtime(t).tm_hour
            day = 1.0 if 8 <= hour <= 18 and time.localtime(t).tm_wday < 5 else 0.08
            busy = max(
                0.0, day * s["load"] * (0.5 + 0.5 * math.sin(t / 1800)) + r.uniform(-0.1, 0.2)
            )
            run = round(busy * 3)
            pts["running"].append([t, float(run)])
            pts["waiting"].append([t, 1.0 if run > 3 else 0.0])
            pts["gen_tps"].append(
                [t, run * r.uniform(15, 25) if s["model"] == "inkling-2-mini" else 0.0]
            )
            pts["prompt_tps"].append([t, busy * r.uniform(500, 3000)])
            pts["kv_usage"].append([t, min(0.9, busy * 0.3)])
            pts["req_per_min"].append([t, busy * r.uniform(2, 8)])
            if run:
                pts["ttft"].append([t, r.uniform(0.3, 3)])
            t += step
        for k in series:
            series[k][s["model"]] = pts[k]
    return {
        "available": True,
        "url": "http://192.168.10.91:9090",
        "source": "detected",
        "range": rng,
        "step": step,
        "start": start,
        "end": end,
        "series": series,
        "errors": {},
        "targets": [
            {
                "job": j,
                "instance": f"{j}:{p}",
                "url": f"http://{j}:{p}/metrics",
                "health": "up",
                "last_error": None,
            }
            for j, p in (("vllm-llm", 8000), ("vllm-embed", 8001), ("vllm-reranker", 8002))
        ],
    }


_CONTAINERS = [
    (
        "vllm-llm",
        "ghcr.io/timothystewart6/vllm-gb10:v0.30.0-gb10.3",
        "running",
        "rag-stack",
        [8000],
        True,
    ),
    ("vllm-small", "nvcr.io/nvidia/vllm:26.04-py3", "running", "rag-stack", [8005], True),
    ("vllm-embed", "nvcr.io/nvidia/vllm:26.04-py3", "running", "rag-stack", [8001], True),
    ("vllm-reranker", "nvcr.io/nvidia/vllm:26.04-py3", "running", "rag-stack", [8002], True),
    ("vllm-asr", "nvcr.io/nvidia/vllm:26.04-py3", "exited", "rag-stack", [8003], True),
    ("prometheus", "prom/prometheus:latest", "running", "rag-stack", [9090], False),
    ("talos", "talos:dev", "running", "app", [7000], False),
]


def _logs(name: str, tail: int, since: float | None) -> dict:
    _advance()
    if name != "vllm-llm":
        rows = [(time.time() - 60, f"{name}: nothing interesting here (preview)")]
    else:
        rows = _state["log"]
    rows = [r for r in rows if since is None or r[0] >= since][-tail:]
    iso = (
        lambda t: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int((t % 1) * 1e6):06d}Z"
    )  # noqa: E731
    return {"container": name, "lines": [{"ts": iso(t), "text": text} for t, text in rows]}


def handle(method: str, path: str, query: dict, data: dict):
    """Returns (status, payload) for a monitoring route, or None for other paths."""
    if not path.startswith(BASE):
        return None
    sub = path[len(BASE) :].strip("/")
    q = {k: v[0] for k, v in query.items()}
    if sub == "live":
        return 200, _live(float(q["since"]) if q.get("since") else None)
    if sub == "refresh":
        return 200, {"servers": len(SERVERS) + 1}
    if sub == "history":
        return 200, _history(q.get("range", "24h"))
    if sub == "containers":
        return 200, {
            "enabled": True,
            "containers": [
                {
                    "id": f"{i:012x}",
                    "name": n,
                    "image": img,
                    "state": st,
                    "status": st,
                    "project": proj,
                    "service": n,
                    "ports": ports,
                    "model_server": ms,
                }
                for i, (n, img, st, proj, ports, ms) in enumerate(_CONTAINERS)
            ],
        }
    if sub.startswith("logs/"):
        return 200, _logs(
            sub[5:], int(q.get("tail", 300)), float(q["since"]) if q.get("since") else None
        )
    return 404, {"detail": "not found"}
