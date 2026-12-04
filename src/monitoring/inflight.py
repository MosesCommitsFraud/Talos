"""Model calls Talos has in flight right now, and who they are for.

vLLM knows how many requests run, not whose they are. Talos does: every call
through ``src.llm_core`` registers here while it runs. The user is taken from
a context variable that the chat route sets before it starts a turn, so the
main answer and every helper call made for that turn (titles, RAG helpers,
sub-agents) carry the same user and the same turn id. Calls made outside any
turn show as ``system``.

Incognito turns are listed without user or session, so the monitoring page
shows the load without revealing who chats incognito.

Only metadata is kept: user, model, endpoint host, timings, token counts from
the server's usage report and the number of characters streamed. Prompts and
answers never enter this module.

Every change (a call starts, produces its first output, ends) is published to
``src.monitoring.hub`` so the monitoring page updates at once.
"""

from __future__ import annotations

import contextvars
import itertools
import threading
import time
import uuid
from collections import deque
from typing import Any, Deque, Dict, List, Optional
from urllib.parse import urlparse

from src.monitoring import hub

_ctx: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "talos_monitoring_request", default=None
)
_lock = threading.Lock()
_ids = itertools.count(1)
_active: Dict[int, "Call"] = {}
# Finished calls, newest last. One hour or 3000 calls, whichever is less.
_recent: Deque[Dict[str, Any]] = deque(maxlen=3000)
RECENT_SECONDS = 60 * 60
_USER_WINDOW = 15 * 60
# A stream whose consumer vanished without closing it would otherwise stay
# "running" forever. No real model call takes this long.
_STALE_SECONDS = 6 * 3600


def set_request(
    owner: Optional[str],
    session_id: Optional[str] = None,
    *,
    incognito: bool = False,
    purpose: str = "chat",
) -> contextvars.Token:
    """Mark the current task as working for ``owner``. Tasks started after
    this inherit the value, which is what makes a detached chat run count.
    Each call starts a new turn: the calls made for it share its id."""
    return _ctx.set(
        {
            "owner": owner or None,
            "session_id": session_id or None,
            "incognito": bool(incognito),
            "purpose": purpose,
            "turn": uuid.uuid4().hex[:12],
        }
    )


def reset_request(token: contextvars.Token) -> None:
    try:
        _ctx.reset(token)
    except (ValueError, RuntimeError):
        pass


def _endpoint_key(url: str) -> str:
    try:
        p = urlparse(url or "")
        if p.hostname:
            return f"{p.hostname}:{p.port}" if p.port else p.hostname
    except Exception:
        pass
    return url or ""


def _int(val: Any) -> Optional[int]:
    try:
        return int(val) if val is not None else None
    except (TypeError, ValueError):
        return None


class Call:
    __slots__ = (
        "id",
        "owner",
        "session_id",
        "incognito",
        "purpose",
        "turn",
        "model",
        "endpoint",
        "kind",
        "started",
        "first_output",
        "ended",
        "chars",
        "status",
        "error",
        "input_tokens",
        "output_tokens",
        "cached_tokens",
        "reasoning_tokens",
    )

    def __init__(self, url: str, model: str, kind: str):
        info = _ctx.get() or {}
        self.id = next(_ids)
        self.incognito = bool(info.get("incognito"))
        self.owner = None if self.incognito else info.get("owner")
        self.session_id = None if self.incognito else info.get("session_id")
        self.purpose = info.get("purpose") or "system"
        self.turn = info.get("turn")
        self.model = model or ""
        self.endpoint = _endpoint_key(url)
        self.kind = kind
        self.started = time.time()
        self.first_output: Optional[float] = None
        self.ended: Optional[float] = None
        self.chars = 0
        self.status = "running"
        self.error: Optional[str] = None
        self.input_tokens: Optional[int] = None
        self.output_tokens: Optional[int] = None
        self.cached_tokens: Optional[int] = None
        self.reasoning_tokens: Optional[int] = None

    def mark_first_output(self) -> None:
        if self.first_output is None:
            self.first_output = time.time()
            hub.publish("calls")

    def output(self, text: str) -> None:
        if not text:
            return
        self.mark_first_output()
        self.chars += len(text)

    def usage(self, data: Dict[str, Any]) -> None:
        """Token counts from the server's usage report (stream end)."""
        if not isinstance(data, dict):
            return
        self.input_tokens = _int(data.get("input_tokens", self.input_tokens))
        self.output_tokens = _int(data.get("output_tokens", self.output_tokens))
        self.cached_tokens = _int(data.get("cached_tokens", self.cached_tokens))
        self.reasoning_tokens = _int(data.get("reasoning_tokens", self.reasoning_tokens))

    def to_dict(self, now: Optional[float] = None) -> Dict[str, Any]:
        now = self.ended or now or time.time()
        ttft = (self.first_output - self.started) if self.first_output else None
        gen_time = (now - self.first_output) if self.first_output else None
        tok_s = None
        if self.output_tokens and gen_time and gen_time > 0.2:
            tok_s = self.output_tokens / gen_time
        return {
            "id": self.id,
            "owner": self.owner,
            "anonymous": self.incognito,
            "session_id": self.session_id,
            "purpose": self.purpose,
            "turn": self.turn,
            "model": self.model,
            "endpoint": self.endpoint,
            "kind": self.kind,
            "started": self.started,
            "first_output": self.first_output,
            "ended": self.ended,
            "elapsed": now - self.started,
            "phase": "generating" if self.first_output else "waiting",
            "ttft": ttft,
            "gen_time": gen_time,
            "chars": self.chars,
            "chars_per_s": (self.chars / gen_time) if gen_time and gen_time > 0.5 else None,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cached_tokens": self.cached_tokens,
            "reasoning_tokens": self.reasoning_tokens,
            "tokens_per_s": tok_s,
            "status": self.status,
            "error": self.error,
        }


def begin(url: str, model: str, kind: str) -> Call:
    call = Call(url, model, kind)
    with _lock:
        _active[call.id] = call
    hub.publish("calls")
    return call


def end(call: Call, status: str = "done", error: Optional[str] = None) -> None:
    call.status = status
    call.error = (error or "")[:300] or None
    call.ended = time.time()
    with _lock:
        _active.pop(call.id, None)
        _recent.append(call.to_dict())
    hub.publish("calls")


class track:
    """``with track(url, model, "call") as call:`` registers one model call."""

    def __init__(self, url: str, model: str, kind: str):
        self.url, self.model, self.kind = url, model, kind
        self.call: Optional[Call] = None

    def __enter__(self) -> Call:
        self.call = begin(self.url, self.model, self.kind)
        return self.call

    def __exit__(self, exc_type, exc, tb) -> bool:
        if self.call is not None:
            if exc_type is None:
                # A stream can report an upstream error without raising.
                failed = self.call.status == "error"
                end(self.call, "error" if failed else "done", self.call.error)
            elif issubclass(exc_type, GeneratorExit) or exc_type.__name__ == "CancelledError":
                end(self.call, "stopped")
            else:
                end(self.call, "error", f"{exc_type.__name__}: {exc}")
        return False


def active() -> List[Dict[str, Any]]:
    now = time.time()
    with _lock:
        for cid in [cid for cid, c in _active.items() if now - c.started > _STALE_SECONDS]:
            _active.pop(cid, None)
        calls = list(_active.values())
    return sorted((c.to_dict(now) for c in calls), key=lambda r: r["started"])


def recent(seconds: float = RECENT_SECONDS, since: Optional[float] = None) -> List[Dict[str, Any]]:
    """Finished calls, newest first. ``since`` keeps only those that ended
    after it, which is how the page fetches just what is new."""
    cutoff = time.time() - seconds
    if since is not None:
        cutoff = max(cutoff, since)
    with _lock:
        rows = [r for r in _recent if r["ended"] > cutoff]
    return list(reversed(rows))


def by_user(seconds: float = _USER_WINDOW) -> List[Dict[str, Any]]:
    """Per user: calls running now and finished in the window."""
    out: Dict[str, Dict[str, Any]] = {}

    def slot(row: Dict[str, Any]) -> Dict[str, Any]:
        if row.get("anonymous"):
            key = "(inkognito)"
        else:
            key = row.get("owner") or "(system)"
        return out.setdefault(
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

    def add(s: Dict[str, Any], row: Dict[str, Any]) -> None:
        s["chars"] += row["chars"]
        s["input_tokens"] += row.get("input_tokens") or 0
        s["output_tokens"] += row.get("output_tokens") or 0
        if row["model"] and row["model"] not in s["models"]:
            s["models"].append(row["model"])

    for row in active():
        s = slot(row)
        s["running"] += 1
        add(s, row)
    for row in recent(seconds):
        s = slot(row)
        s["finished"] += 1
        if row["status"] == "error":
            s["errors"] += 1
        add(s, row)
    return sorted(out.values(), key=lambda s: (-s["running"], -s["finished"], s["user"]))


def _reset_for_tests() -> None:
    with _lock:
        _active.clear()
        _recent.clear()
