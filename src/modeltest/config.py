"""Settings of the model test suite: time limits and grader options.

Kept in data/modeltest/config.json rather than the global settings, so the
suite owns its keys. A test run copies these at its start (ModelTestRun.options)
and may override any of them, so a running test never changes under it.
"""

from __future__ import annotations

import json
import os
import threading
from typing import Any, Dict

from core.atomic_io import atomic_write_json
from src.constants import DATA_DIR

CONFIG_PATH = os.path.join(DATA_DIR, "modeltest", "config.json")

# key: (default, minimum, maximum) for numbers; plain default otherwise.
NUMBERS: Dict[str, tuple] = {
    # One turn (question or follow-up) may take this long, then it is stopped
    # and the next turn is asked. Research with helpers takes up to ~25 min.
    "turn_timeout_min": (45, 1, 600),
    # All turns of one question together.
    "question_timeout_min": (120, 1, 1440),
    "pause_between_turns_s": (2, 0, 600),
    # A pause after each question, e.g. so web search engines don't throttle.
    "pause_between_questions_s": (0, 0, 3600),
    # One grading call to Claude.
    "grade_timeout_min": (10, 1, 120),
    # Longest wait when Claude's usage limit is reached, then grading gives up.
    "limit_max_wait_min": (300, 5, 1440),
    # Whole test run; 0 = no limit.
    "run_max_hours": (0, 0, 168),
    # Agent rounds per turn during tests; 0 = no cap, -1 = keep Talos's setting.
    "max_rounds": (-1, -1, 1000),
    "runs": (3, 1, 10),
}
CHOICES: Dict[str, tuple] = {
    "reasoning_effort": ("low", ("low", "medium", "high")),
    "grader_model": ("opus", ("opus", "sonnet", "haiku")),
    "grader_effort": ("medium", ("low", "medium", "high", "xhigh", "max")),
}
FLAGS: Dict[str, bool] = {
    "grader_enabled": True,
    # Let Claude check facts on the web while grading (counts against its quota).
    "grader_web_check": False,
}

_lock = threading.Lock()


def defaults() -> Dict[str, Any]:
    out: Dict[str, Any] = {k: v[0] for k, v in NUMBERS.items()}
    out.update({k: v[0] for k, v in CHOICES.items()})
    out.update(FLAGS)
    return out


def clean(values: Dict[str, Any], base: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """Known keys only, numbers clamped to their range, choices checked."""
    out = dict(base or defaults())
    for key, value in (values or {}).items():
        if key in NUMBERS:
            _, lo, hi = NUMBERS[key]
            try:
                num = float(value)
            except (TypeError, ValueError):
                raise ValueError(f"{key}: keine Zahl")
            num = max(lo, min(hi, num))
            out[key] = int(num) if float(num).is_integer() else num
        elif key in CHOICES:
            if value not in CHOICES[key][1]:
                raise ValueError(f"{key}: erlaubt sind {', '.join(CHOICES[key][1])}")
            out[key] = value
        elif key in FLAGS:
            out[key] = bool(value)
    return out


def load() -> Dict[str, Any]:
    with _lock:
        try:
            with open(CONFIG_PATH, encoding="utf-8") as f:
                stored = json.load(f)
        except (OSError, ValueError):
            stored = {}
    try:
        return clean(stored)
    except ValueError:
        return defaults()


def save(values: Dict[str, Any]) -> Dict[str, Any]:
    merged = clean(values, load())
    with _lock:
        os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
        atomic_write_json(CONFIG_PATH, merged, indent=2)
    return merged


def describe() -> Dict[str, Any]:
    """Ranges and choices, for the settings form."""
    return {
        "numbers": {k: {"default": d, "min": lo, "max": hi} for k, (d, lo, hi) in NUMBERS.items()},
        "choices": {k: {"default": d, "options": list(opts)} for k, (d, opts) in CHOICES.items()},
        "flags": dict(FLAGS),
    }
