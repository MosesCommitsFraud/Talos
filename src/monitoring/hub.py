"""Wakes the monitoring streams when something changed.

Producers (the scraper after each round, the in-flight registry when a call
starts, produces its first output or ends) call ``publish``. Every open
monitoring stream holds a subscription and wakes up on it. Model calls also
run in worker threads (the synchronous ``llm_call``), so ``publish`` is
thread-safe: it hands the wake-up to each subscriber's own event loop.
"""

from __future__ import annotations

import asyncio
import threading
from typing import Set


class Subscription:
    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.event = asyncio.Event()
        self.kinds: Set[str] = set()

    def _set(self, kind: str) -> None:
        self.kinds.add(kind)
        self.event.set()

    async def wait(self, timeout: float) -> Set[str]:
        """Kinds published since the last call; empty after ``timeout``."""
        try:
            await asyncio.wait_for(self.event.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        self.event.clear()
        kinds, self.kinds = self.kinds, set()
        return kinds


_lock = threading.Lock()
_subs: Set[Subscription] = set()


def subscribe() -> Subscription:
    sub = Subscription()
    with _lock:
        _subs.add(sub)
    return sub


def unsubscribe(sub: Subscription) -> None:
    with _lock:
        _subs.discard(sub)


def count() -> int:
    with _lock:
        return len(_subs)


def publish(kind: str) -> None:
    with _lock:
        subs = list(_subs)
    for sub in subs:
        try:
            sub.loop.call_soon_threadsafe(sub._set, kind)
        except RuntimeError:  # loop closed: the stream is gone
            unsubscribe(sub)
