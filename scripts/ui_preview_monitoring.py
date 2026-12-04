"""Mock of /api/admin/monitoring/* for scripts/ui_preview.py.

Standard library only, like the rest of the preview. The numbers follow the
clock: every second each server gets a new point from a random walk, model
calls start, write their first token and finish, and the vLLM log grows, so
the page moves as it would against real servers. ``/stream`` pushes like the
real one (a complete state, then what is new).
"""

from __future__ import annotations

import json
import math
import random
import time
import uuid

BASE = "/api/admin/monitoring"
INTERVAL = 1.0
KEEP = 15 * 60
KEEP_CALLS = 60 * 60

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


def _point(s: dict, t: float, last: dict) -> dict:
    wave = 0.5 + 0.5 * math.sin(t / 120 + s["load"] * 3)
    running = max(0, round(_walk(last.get("running", 0), 0, 6 * s["load"] * wave + 0.4, 1.0)))
    is_llm = s["model"] not in ("qwen3-reranker", "qwen3-embed")
    gen = running * _rng.uniform(18, 28) if running and is_llm else 0.0
    prompt = running * _rng.uniform(300, 1800) * (1 if is_llm else 3)
    done = running * _rng.uniform(0.3, 1.2) if running else 0.0
    kv = (
        _walk(last.get("kv_usage", 0.05), 0.0, 0.75, 0.03)
        if running
        else max(0.0, last.get("kv_usage", 0.05) - 0.03)
    )
    busy = 1 + running / 3
    ttft50 = _rng.uniform(0.3, 0.8) * busy if is_llm else _rng.uniform(0.05, 0.2) * busy
    tot = _state["totals"][s["root"]]
    tot["gen"] += gen * INTERVAL
    tot["prompt"] += prompt * INTERVAL
    tot["req"] += done / 60
    return {
        "t": t,
        "up": True,
        "running": float(running),
        "waiting": float(1 if running > 4 else 0),
        "kv_usage": kv,
        "gen_tps": gen,
        "prompt_tps": prompt,
        "cached_tps": prompt * _rng.uniform(0.7, 0.95),
        "req_per_min": done * 2,
        "fin_stop": done * 1.8,
        "fin_length": done * 0.2 if is_llm else 0.0,
        "fin_error": 1.0 if _rng.random() < 0.01 else 0.0,
        "preempt_per_min": 0.0,
        "cache_hit_rate": _rng.uniform(0.82, 0.97) if running else None,
        "ttft": ttft50 * 1.2,
        "ttft_p50": ttft50,
        "ttft_p95": ttft50 * _rng.uniform(2.5, 4),
        "queue": _rng.uniform(0, 0.2) * busy,
        "queue_p95": _rng.uniform(0.2, 1.5) * busy,
        "prefill": ttft50 * 0.9,
        "e2e": ttft50 * 20 if is_llm else ttft50,
        "e2e_p50": ttft50 * 15 if is_llm else ttft50,
        "e2e_p95": ttft50 * 60 if is_llm else ttft50 * 3,
        "decode": ttft50 * 18 if is_llm else 0.0,
        "itl": _rng.uniform(0.03, 0.06) if is_llm else None,
        "itl_p95": _rng.uniform(0.06, 0.12) if is_llm else None,
        "spec_accept": _rng.uniform(0.25, 0.4) if s["spec"] else None,
        "prompt_len_p50": 40000.0 if is_llm else 900.0,
        "prompt_len_p95": 160000.0 if is_llm else 1800.0,
        "gen_len_p50": 900.0 if is_llm else 1.0,
        "gen_len_p95": 6000.0 if is_llm else 1.0,
        "window_requests": done * 60,
        "errors": 0.0,
    }


def _advance() -> None:
    now = time.time()
    if _state["t"] is None:
        _state["t"] = now - KEEP
        for s in SERVERS:
            _state["totals"][s["root"]] = {
                "req": 900 * s["load"],
                "gen": 6e5 * s["load"],
                "prompt": 6e7 * s["load"],
            }
    while _state["t"] + INTERVAL <= now:
        t = _state["t"] + INTERVAL
        _state["t"] = t
        for s in SERVERS:
            pts = _state["points"][s["root"]]
            p = _point(s, t, pts[-1] if pts else {})
            pts.append(p)
            while pts and pts[0]["t"] < now - KEEP:
                pts.pop(0)
            if s["model"] == "inkling-2-mini" and p["running"] and _rng.random() < 0.2:
                stamp = time.strftime("%m-%d %H:%M:%S", time.localtime(t))
                _state["log"].append(
                    (
                        t,
                        f"(APIServer pid=1) INFO {stamp} [loggers.py:257] Engine 000: "
                        f"Avg prompt throughput: {p['prompt_tps']:.1f} tokens/s, "
                        f"Avg generation throughput: {p['gen_tps']:.1f} tokens/s, "
                        f"Running: {int(p['running'])} reqs, Waiting: 0 reqs, "
                        f"GPU KV cache usage: {p['kv_usage'] * 100:.1f}%, "
                        "Prefix cache hit rate: 91.2%",
                    )
                )
                _state["log"].append(
                    (
                        t,
                        "(APIServer pid=1) INFO:     172.18.0.5:40122 - "
                        '"POST /v1/chat/completions HTTP/1.1" 200 OK',
                    )
                )
            if _rng.random() < 0.004:
                _state["log"].append(
                    (
                        t,
                        "(APIServer pid=1) WARNING 12-04 10:12:01 [protocol.py:118] The following "
                        "fields were present in the request but ignored: {'enable_thinking'}",
                    )
                )
        _calls_step(t)
    _state["log"] = _state["log"][-3000:]


def _new_turn(t: float) -> None:
    owner = _rng.choice(USERS)
    anon = owner is None and _rng.random() < 0.5
    turn = uuid.uuid4().hex[:12]
    rounds = _rng.randint(1, 4)
    start = t
    for i in range(rounds):
        main = i < rounds - 1 or _rng.random() < 0.8
        ttft = _rng.uniform(0.3, 6) if main else _rng.uniform(0.1, 0.8)
        dur = ttft + (_rng.uniform(3, 50) if main else _rng.uniform(0.5, 3))
        _state["calls"].append(
            {
                "id": _state["next_id"],
                "owner": owner,
                "anonymous": anon,
                "session_id": "s-" + turn[:6],
                "purpose": "chat" if owner or anon else "system",
                "turn": turn,
                "model": "inkling-2-mini" if main else "qwen3-small",
                "endpoint": "192.168.10.91:8000" if main else "192.168.10.91:8005",
                "kind": "stream" if main else "call",
                "started": start,
                "ttft_plan": ttft,
                "dur": dur,
                "input": int(_rng.uniform(8000, 120000) if main else _rng.uniform(500, 4000)),
                "output": int(_rng.uniform(100, 2500) if main else _rng.uniform(5, 80)),
            }
        )
        _state["next_id"] += 1
        start += dur + _rng.uniform(0.2, 2)


def _public(c: dict, now: float) -> dict:
    ended = c.get("ended")
    at = ended or now
    first = c["started"] + c["ttft_plan"] if c["kind"] == "stream" else None
    if first and first > at:
        first = None
    gen_time = (at - first) if first else None
    done = ended is not None
    out_tokens = c["output"] if done else None
    anon = c["anonymous"]
    return {
        "id": c["id"],
        "owner": None if anon else c["owner"],
        "anonymous": anon,
        "session_id": None if anon else c["session_id"],
        "purpose": c["purpose"],
        "turn": c["turn"],
        "model": c["model"],
        "endpoint": c["endpoint"],
        "kind": c["kind"],
        "started": c["started"],
        "first_output": first,
        "ended": ended,
        "elapsed": at - c["started"],
        "phase": "generating" if first else "waiting",
        "ttft": (first - c["started"]) if first else None,
        "gen_time": gen_time,
        "chars": int((gen_time or 0) * 80) if c["kind"] == "stream" else c["output"] * 4,
        "chars_per_s": 80.0 if gen_time and gen_time > 0.5 else None,
        "input_tokens": c["input"] if done else None,
        "output_tokens": out_tokens,
        "cached_tokens": int(c["input"] * 0.9) if done else None,
        "reasoning_tokens": int(out_tokens * 0.3) if out_tokens and c["kind"] == "stream" else None,
        "tokens_per_s": (out_tokens / gen_time) if out_tokens and gen_time else None,
        "status": c.get("status", "running"),
        "error": c.get("error"),
    }


def _calls_step(t: float) -> None:
    for c in list(_state["calls"]):
        if c["started"] > t:
            continue
        if t - c["started"] > c["dur"]:
            _state["calls"].remove(c)
            c["ended"] = c["started"] + c["dur"]
            if _rng.random() < 0.03:
                c["status"], c["error"] = "error", "HTTPStatusError: 503 Service Unavailable"
            else:
                c["status"] = "done"
            _state["recent"].insert(0, _public(c, t))
    _state["recent"] = [r for r in _state["recent"] if r["ended"] > t - KEEP_CALLS][:3000]
    if len({c["turn"] for c in _state["calls"]}) < 4 and _rng.random() < 0.12:
        _new_turn(t)


def _users(calls: list, recent: list) -> list:
    out: dict = {}
    window = time.time() - 15 * 60
    for row, running in [(c, True) for c in calls] + [
        (r, False) for r in recent if r["ended"] > window
    ]:
        key = "(inkognito)" if row["anonymous"] else (row["owner"] or "(system)")
        s = out.setdefault(
            key,
            {
                "user": key,
                "running": 0,
                "finished": 0,
                "errors": 0,
                "chars": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "models": [],
            },
        )
        s["running" if running else "finished"] += 1
        s["chars"] += row["chars"]
        s["input_tokens"] += row["input_tokens"] or 0
        s["output_tokens"] += row["output_tokens"] or 0
        if row["status"] == "error":
            s["errors"] += 1
        if row["model"] not in s["models"]:
            s["models"].append(row["model"])
    return sorted(out.values(), key=lambda s: (-s["running"], -s["finished"], s["user"]))


def _live(since: float | None, calls_since: float | None = None, full: bool = True) -> dict:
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
    calls = [_public(c, now) for c in _state["calls"] if c["started"] <= now]
    recent = [r for r in _state["recent"] if calls_since is None or r["ended"] > calls_since]
    state = {
        "now": now,
        "interval": INTERVAL,
        "last_tick": _state["t"],
        "servers": servers,
        "calls": calls,
        "users": _users(calls, _state["recent"]),
        "recent": recent,
        "docker": {"enabled": True},
    }
    if full:
        state["prometheus"] = {"url": "http://192.168.10.91:9090", "source": "detected"}
    return state


def stream(interval: float):
    """Generator of SSE chunks, like routes/monitoring_routes.py ``/stream``."""
    since = None
    calls_since = None
    first = True
    while True:
        state = _live(since, calls_since, full=first)
        state["full"] = first
        first = False
        for s in state["servers"]:
            for p in s["points"]:
                since = p["t"] if since is None or p["t"] > since else since
        if state["recent"]:
            calls_since = max(r["ended"] for r in state["recent"])
        yield f"event: state\ndata: {json.dumps(state)}\n\n".encode()
        time.sleep(max(INTERVAL, interval))


_RANGES = {"1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800}
_HIST_KEYS = (
    "gen_tps prompt_tps cached_tps running waiting kv_usage req_per_min fin_stop fin_length "
    "fin_error preempt_per_min cache_hit_rate spec_accept ttft ttft_p50 ttft_p95 e2e e2e_p50 "
    "e2e_p95 queue queue_p95 itl itl_p95 prefill prefill_p95 decode prompt_len_p50 "
    "prompt_len_p95 gen_len_p50 gen_len_p95"
).split()


def _history(start: float, end: float) -> dict:
    span = end - start
    step = max(15, int(math.ceil(span / 300 / 15) * 15))
    series: dict = {k: {} for k in _HIST_KEYS}
    for s in SERVERS[:1] + SERVERS[2:]:  # qwen3-small is not scraped, as on the Spark
        pts: dict = {k: [] for k in _HIST_KEYS}
        t = math.floor(start / step) * step
        while t <= end:
            lt = time.localtime(t)
            r = random.Random(int(t) * 7 + len(s["model"]))
            day = 1.0 if 8 <= lt.tm_hour <= 18 and lt.tm_wday < 5 else 0.08
            busy = max(
                0.0, day * s["load"] * (0.5 + 0.5 * math.sin(t / 1800)) + r.uniform(-0.1, 0.2)
            )
            p = _point_hist(s, busy, r)
            for k in _HIST_KEYS:
                if p.get(k) is not None:
                    pts[k].append([t, p[k]])
            t += step
        for k in _HIST_KEYS:
            series[k][s["model"]] = pts[k]
    return {
        "available": True,
        "url": "http://192.168.10.91:9090",
        "source": "detected",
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


def _point_hist(s: dict, busy: float, r: random.Random) -> dict:
    run = round(busy * 3)
    llm = s["model"] == "inkling-2-mini"
    ttft = (0.4 + busy * 1.5) * r.uniform(0.8, 1.2) if llm else 0.1 + busy * 8
    return {
        "running": float(run),
        "waiting": 1.0 if run > 3 else 0.0,
        "gen_tps": run * r.uniform(15, 25) if llm else 0.0,
        "prompt_tps": busy * r.uniform(500, 3000),
        "cached_tps": busy * r.uniform(400, 2800),
        "kv_usage": min(0.9, busy * 0.3),
        "req_per_min": busy * r.uniform(2, 8),
        "fin_stop": busy * r.uniform(2, 7),
        "fin_length": busy * r.uniform(0, 1) if llm else 0.0,
        "fin_error": 0.0,
        "preempt_per_min": 0.0,
        "cache_hit_rate": r.uniform(0.85, 0.99) if busy > 0.05 else None,
        "spec_accept": r.uniform(0.25, 0.5) if s["spec"] else None,
        "ttft": ttft if run else None,
        "ttft_p50": ttft * 0.8 if run else None,
        "ttft_p95": ttft * 3 if run else None,
        "e2e": ttft * 20 if run else None,
        "e2e_p50": ttft * 12 if run else None,
        "e2e_p95": ttft * 50 if run else None,
        "queue": busy * 0.3 if run else None,
        "queue_p95": busy * 2 if run else None,
        "itl": r.uniform(0.03, 0.06) if llm and run else None,
        "itl_p95": r.uniform(0.07, 0.15) if llm and run else None,
        "prefill": ttft * 0.9 if run else None,
        "prefill_p95": ttft * 2.5 if run else None,
        "decode": ttft * 18 if llm and run else None,
        "prompt_len_p50": 40000.0 if llm else 900.0,
        "prompt_len_p95": 180000.0 if llm else 1800.0,
        "gen_len_p50": 1200.0 if llm else 1.0,
        "gen_len_p95": 9000.0 if llm else 1.0,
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


def _iso(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int((t % 1) * 1e6):06d}Z"


def _logs(name: str, tail: int, since: float | None) -> dict:
    _advance()
    if name != "vllm-llm":
        rows = [(time.time() - 60, f"{name}: nothing interesting here (preview)")]
    else:
        rows = _state["log"]
    rows = [r for r in rows if since is None or r[0] >= since][-tail:]
    return {"container": name, "lines": [{"ts": _iso(t), "text": text} for t, text in rows]}


def handle(method: str, path: str, query: dict, data: dict):
    """(status, payload) for a monitoring route, None for other paths.
    ``/stream`` returns ("stream", generator of bytes)."""
    if not path.startswith(BASE):
        return None
    sub = path[len(BASE) :].strip("/")
    q = {k: v[0] for k, v in query.items()}
    num = lambda k: float(q[k]) if q.get(k) else None  # noqa: E731
    if sub == "stream":
        return "stream", stream(num("interval") or 0.0)
    if sub == "live":
        return 200, _live(num("since"), num("calls_since"))
    if sub == "refresh":
        return 200, {"servers": len(SERVERS) + 1}
    if sub == "history":
        if q.get("start") and q.get("end"):
            return 200, _history(float(q["start"]), min(float(q["end"]), time.time()))
        end = time.time()
        return 200, _history(end - _RANGES.get(q.get("range", "24h"), 86400), end)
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
        return 200, _logs(sub[5:], int(q.get("tail", 300)), num("since"))
    return 404, {"detail": "not found"}
