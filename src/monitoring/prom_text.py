"""Minimal parser for the Prometheus text exposition format.

vLLM serves its metrics as plain text on ``/metrics``. Talos reads them
directly (no ``prometheus_client`` dependency) so the live view also covers
model servers that no Prometheus scrapes, such as a helper model added later.

Only what the monitoring page needs is handled: samples with labels and a
float value. ``# HELP``/``# TYPE`` lines and timestamps are ignored.
"""

from __future__ import annotations

import math
from typing import Dict, Iterable, List, Optional, Tuple

Labels = Tuple[Tuple[str, str], ...]
Sample = Tuple[str, Labels, float]


def _parse_labels(raw: str) -> Labels:
    """Parse ``a="1",b="x\\"y"`` into a sorted tuple of pairs."""
    out: List[Tuple[str, str]] = []
    i, n = 0, len(raw)
    while i < n:
        while i < n and raw[i] in " ,":
            i += 1
        if i >= n:
            break
        eq = raw.find("=", i)
        if eq < 0:
            break
        key = raw[i:eq].strip()
        i = eq + 1
        if i >= n or raw[i] != '"':
            break
        i += 1
        buf: List[str] = []
        while i < n and raw[i] != '"':
            ch = raw[i]
            if ch == "\\" and i + 1 < n:
                nxt = raw[i + 1]
                buf.append({"n": "\n", '"': '"', "\\": "\\"}.get(nxt, nxt))
                i += 2
                continue
            buf.append(ch)
            i += 1
        i += 1  # closing quote
        out.append((key, "".join(buf)))
    return tuple(sorted(out))


def _parse_value(raw: str) -> Optional[float]:
    raw = raw.strip()
    if not raw:
        return None
    low = raw.lower()
    if low in ("nan",):
        return math.nan
    if low in ("+inf", "inf"):
        return math.inf
    if low == "-inf":
        return -math.inf
    try:
        return float(raw)
    except ValueError:
        return None


def parse(text: str) -> List[Sample]:
    """Return every sample in ``text`` as ``(name, labels, value)``."""
    samples: List[Sample] = []
    for line in (text or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        brace = line.find("{")
        space = line.find(" ")
        if brace >= 0 and (space < 0 or brace < space):
            end = line.rfind("}")
            if end < brace:
                continue
            name = line[:brace]
            labels = _parse_labels(line[brace + 1 : end])
            rest = line[end + 1 :].strip()
        else:
            if space < 0:
                continue
            name = line[:space]
            labels = ()
            rest = line[space + 1 :].strip()
        value = _parse_value(rest.split(" ")[0] if rest else "")
        if value is None or not name:
            continue
        samples.append((name, labels, value))
    return samples


class MetricSet:
    """Samples of one scrape, indexed for quick lookups by name."""

    def __init__(self, samples: Iterable[Sample]):
        self._by_name: Dict[str, List[Tuple[Dict[str, str], float]]] = {}
        for name, labels, value in samples:
            self._by_name.setdefault(name, []).append((dict(labels), value))

    def names(self) -> List[str]:
        return list(self._by_name)

    def has(self, name: str) -> bool:
        return name in self._by_name

    def series(self, name: str) -> List[Tuple[Dict[str, str], float]]:
        return list(self._by_name.get(name, ()))

    def total(self, name: str, **match: str) -> Optional[float]:
        """Sum of all series of ``name`` whose labels contain ``match``."""
        rows = self._by_name.get(name)
        if not rows:
            return None
        total = 0.0
        found = False
        for labels, value in rows:
            if all(labels.get(k) == v for k, v in match.items()):
                if math.isnan(value):
                    continue
                total += value
                found = True
        return total if found else None

    def label_values(self, name: str, label: str) -> List[str]:
        seen: List[str] = []
        for labels, _ in self._by_name.get(name, ()):
            val = labels.get(label)
            if val is not None and val not in seen:
                seen.append(val)
        return seen

    def by_label(self, name: str, label: str) -> Dict[str, float]:
        """Sum of ``name`` per value of ``label``."""
        out: Dict[str, float] = {}
        for labels, value in self._by_name.get(name, ()):
            key = labels.get(label)
            if key is None or math.isnan(value):
                continue
            out[key] = out.get(key, 0.0) + value
        return out
