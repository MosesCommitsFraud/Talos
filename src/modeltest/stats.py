"""Figures of a test run, per category: shared by the grader's overall
assessment, the comparison view and the export."""

from __future__ import annotations

import statistics
from typing import Any, Dict, Iterable, List, Optional

from src.modeltest.catalog import category_of

# How "Aufgabe gelöst" counts, as in the workbook's formula column.
SUCCESS = {"ja": 1.0, "teilweise": 0.5, "nein": 0.0}


def _num(value: Any) -> Optional[float]:
    try:
        return float(value) if value not in (None, "") else None
    except (TypeError, ValueError):
        return None


def _median(values: List[float]) -> Optional[float]:
    return round(statistics.median(values), 2) if values else None


def _mean(values: List[float]) -> Optional[float]:
    return round(statistics.fmean(values), 2) if values else None


def summarize(
    rows: Iterable[Dict[str, Any]], categories: Dict[str, str] | None = None
) -> Dict[str, Any]:
    """`rows`: results with question_id, status, grade (dict) and metrics.

    Returns {"total": {...}, "by_category": {cat: {...}}}. Only answered or
    graded results count; success, scores and hallucinations only graded ones.
    """
    categories = categories or {}
    buckets: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        if row.get("status") not in ("answered", "graded"):
            continue
        cat = categories.get(row["question_id"]) or category_of(row["question_id"])
        buckets.setdefault(cat, []).append(row)
        buckets.setdefault("_all", []).append(row)
    out = {"by_category": {}, "total": _figures([])}
    for cat, items in buckets.items():
        figures = _figures(items)
        if cat == "_all":
            out["total"] = figures
        else:
            out["by_category"][cat] = figures
    return out


def _figures(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    graded = [r for r in items if r.get("grade")]
    times = [
        t
        for t in (_num((r.get("metrics") or {}).get("Antwortzeit [s]")) for r in items)
        if t is not None
    ]
    tps = [t for t in (_num((r.get("metrics") or {}).get("Tokens/s")) for r in items) if t]
    success = [
        SUCCESS[g["grade"].get("solved")] for g in graded if g["grade"].get("solved") in SUCCESS
    ]
    scores = [s for s in (_num(g["grade"].get("score")) for g in graded) if s is not None]
    return {
        "answered": len(items),
        "graded": len(graded),
        "success": round(sum(success) / len(success), 2) if success else None,
        "score": _mean(scores),
        "hallucinations": sum(1 for g in graded if g["grade"].get("hallucination") == "ja"),
        "violations": sum(int(_num(g["grade"].get("rule_violations")) or 0) for g in graded),
        "loops": sum(1 for g in graded if g["grade"].get("loop") == "ja"),
        "time_mean_s": _mean(times),
        "time_median_s": _median(times),
        "tps_median": _median(tps),
        "tool_errors": sum(
            int(_num((r.get("metrics") or {}).get("Fehlerhafte Tool-Calls")) or 0) for r in items
        ),
    }
