"""Number check: are the figures an answer derives from tool results right?

In the K5 model test the raw numbers from SQL were nearly always right, but the
ones the model worked out from them often were not: "fast dreimal" for a factor
of 2.4, 58 % for 56.5 %, ten negative months where there were eight. That is a
weakness of mental arithmetic, so the check never asks a model to calculate:

1. Talos itself looks for every number of the answer in the turn's tool
   results, allowing for rounding, thousands/millions and percent. A number
   found there is taken as is. When every number is found, nothing else runs.
2. For the rest, the answering model only says how each value was formed from
   numbers in the results, as an arithmetic formula ("5600/2350"). Talos works
   the formula out exactly and compares. A value without a formula is left
   alone: unknown is not wrong.

What differs beyond rounding is listed under the answer for the reader, with
the value the data gives. Runs in the modes of the RAG checks (off, shadow, on;
setting ``number_gate``). Any failure counts as passed: it never blocks an answer.
"""

from __future__ import annotations

import ast
import json
import logging
import operator
import re
import time
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

logger = logging.getLogger(__name__)

_MAX_RESULTS_CHARS = 24000
_MAX_ANSWER_CHARS = 6000
_MAX_CHECKS = 12
# Tools whose output is data an answer computes from. Display and file tools
# only echo what the model sent them, so they would vouch for its own numbers.
_DATA_TOOLS_SKIP = {
    "render_widget",
    "render_ui",
    "present_files",
    "show_image",
    "view_image",
    "write_file",
    "edit_file",
    "create_document",
    "edit_document",
    "update_plan",
    "ask_user",
    "memory",
    "db_memory",
    "read_skill",
}

_NUM_RE = re.compile(r"(?<![\w.,])-?\d{1,3}(?:[., ' ]\d{3})+(?:[.,]\d+)?(?![\d])|-?\d+(?:[.,]\d+)?")
_SCALE_WORDS = re.compile(
    r"^\s*(tsd\.?|tausend|k\b|mio\.?|millionen|million|mrd\.?|milliarden|billion|bn\b|%|prozent)",
    re.I,
)

_HEDGE = r"(?:fast|knapp|rund|etwa|gut|über|ungefähr|almost|nearly|about|roughly|over)"
_FACTOR_RE = re.compile(
    rf"(?:\b{_HEDGE}\s+)?(?:\b(?:doppelt|zweimal|dreimal|viermal|fünfmal|sechsmal|zehnmal|"
    r"verdoppelt|verdreifacht|vervierfacht|halb so|twice|three times|four times|five times|"
    r"ten times|tripled|doubled)\b|\b\d+(?:[.,]\d+)?\s*-?\s*(?:fach|mal)\b)",
    re.I,
)
_HEDGE_RE = re.compile(rf"^{_HEDGE}\b", re.I)

_PROMPT = (
    "You map figures in an answer to the tool results they were computed from. You do "
    "not calculate. For each listed figure, give the arithmetic that produces it from "
    "numbers that appear in the tool results, using only + - * / and parentheses, the "
    "numbers written plainly (1234.5). A percentage is written as a percent, e.g. "
    "(a-b)/b*100; a factor like 'fast dreimal' or '2,4-fach' as a/b. If a figure was "
    "not derived from the results (a year, a count from the question, general "
    "knowledge), or you cannot tell, leave it out. Reply with JSON only: "
    '{"checks": [{"figure": "exact text from the answer", "value": number the answer '
    'states, "formula": "arithmetic"}]}'
)


# ── Numbers ─────────────────────────────────────────────────────────────────


def _readings(raw: str) -> Set[float]:
    """Every value a written number can mean (1.234 is 1234 in German, 1.234
    in English), so a match never depends on guessing the locale."""
    s = raw.replace(" ", "").replace("'", "").replace(" ", "")
    out: Set[float] = set()
    for dec in (".", ","):
        group = "," if dec == "." else "."
        t = s
        if t.count(dec) > 1:
            continue
        parts = t.split(dec)
        if len(parts) == 2 and group in parts[1]:
            continue
        t = t.replace(group, "").replace(dec, ".")
        try:
            out.add(float(t))
        except ValueError:
            pass
    return out


def _numbers_with_scale(text: str) -> List[Tuple[str, Set[float], str]]:
    """(raw, readings, scale word) for each number in ``text``."""
    out = []
    for m in _NUM_RE.finditer(text or ""):
        raw = m.group(0)
        follow = _SCALE_WORDS.match(text[m.end() : m.end() + 14])
        out.append((raw, _readings(raw), (follow.group(1).lower() if follow else "")))
    return out


def _scaled(values: Set[float], scale: str) -> Set[float]:
    factor = {"tsd": 1e3, "tausend": 1e3, "k": 1e3, "mio": 1e6, "millionen": 1e6}
    factor.update({"million": 1e6, "mrd": 1e9, "milliarden": 1e9, "billion": 1e9, "bn": 1e9})
    f = factor.get(scale.rstrip("."), 1.0)
    return {v * f for v in values}


def _decimals(raw: str) -> int:
    m = re.search(r"[.,](\d{1,2})$", raw)
    return len(m.group(1)) if m else 0


def _close(stated: float, actual: float, decimals: int) -> bool:
    """Equal up to how the answer rounded it."""
    if actual == stated:
        return True
    half_unit = 0.5 * 10 ** (-decimals) * 1.01
    return abs(stated - actual) <= max(half_unit, abs(actual) * 0.005)


def _is_year(raw: str, values: Set[float]) -> bool:
    return bool(re.fullmatch(r"(19|20)\d\d", raw))


def untraced_numbers(answer: str, results: str, question: str = "") -> List[str]:
    """Numbers of the answer found in neither the tool results nor the question."""
    known: List[float] = []
    for _, values, scale in _numbers_with_scale(results) + _numbers_with_scale(question):
        known.extend(values | _scaled(values, scale))
    known_set = set(known)
    out: List[str] = []
    for raw, values, scale in _numbers_with_scale(answer):
        digits = sum(c.isdigit() for c in raw)
        if digits < 2 or _is_year(raw, values) or raw in out:
            continue
        candidates = values | _scaled(values, scale)
        if candidates & known_set:
            continue
        dec = _decimals(raw)
        if any(_close(c, k, dec) for c in candidates for k in known if k):
            continue
        out.append(raw)
    # Factors in words ("fast dreimal", "doppelt so hoch", "3-fach") have no
    # number of two digits, but they are derived figures all the same.
    for m in _FACTOR_RE.finditer(answer or ""):
        phrase = m.group(0).strip()
        if phrase and phrase not in out:
            # The phrase says more than its bare number ("fast 2,4-mal" vs "2,4").
            out = [n for n in out if n not in phrase]
            out.append(phrase)
    return out


# ── Formulas ────────────────────────────────────────────────────────────────

_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}


def evaluate(formula: str) -> Optional[float]:
    """+ - * / and parentheses on plain numbers; None for anything else."""
    text = str(formula or "").replace(",", ".").replace("×", "*").replace("÷", "/")
    if len(text) > 400:
        return None
    try:
        tree = ast.parse(text, mode="eval")
    except SyntaxError:
        return None

    def walk(node: ast.AST) -> float:
        if isinstance(node, ast.Expression):
            return walk(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return float(node.value)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
            v = walk(node.operand)
            return -v if isinstance(node.op, ast.USub) else v
        if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](walk(node.left), walk(node.right))
        raise ValueError("not plain arithmetic")

    try:
        return walk(tree)
    except (ValueError, ZeroDivisionError, OverflowError):
        return None


def _formula_numbers(formula: str) -> List[float]:
    return [float(x) for x in re.findall(r"\d+(?:\.\d+)?", str(formula).replace(",", "."))]


def _fmt(value: float) -> str:
    if abs(value) >= 100:
        text = f"{value:,.0f}".replace(",", ".")
    elif abs(value) >= 10:
        text = f"{value:.1f}".replace(".", ",")
    else:
        text = f"{value:.2f}".replace(".", ",")
    return text


def _stated_value(check: Dict[str, Any]) -> Optional[float]:
    v = check.get("value")
    if isinstance(v, (int, float)):
        return float(v)
    readings = _readings(str(v or ""))
    return min(readings) if len(readings) == 1 else None


def judge(checks: Iterable[Dict[str, Any]], answer: str, known: Set[float]) -> List[Dict[str, Any]]:
    """The checks whose stated value is off from what its formula gives.

    A formula must be built from numbers that are in the tool results, or the
    mapping is the checker's own invention and says nothing."""
    wrong = []
    for c in checks:
        figure = str(c.get("figure") or "").strip()
        formula = str(c.get("formula") or "").strip()
        stated = _stated_value(c)
        if not figure or not formula or stated is None or figure.lower() not in answer.lower():
            continue
        operands = _formula_numbers(formula)
        if not operands or not all(
            any(_close(o, k, 2) for k in known) or o in (100.0, 1000.0, 1.0) for o in operands
        ):
            continue
        actual = evaluate(formula)
        if actual is None:
            continue
        raw = re.search(r"\d+(?:[.,]\d+)?", figure)
        dec = _decimals(raw.group(0)) if raw else 0
        tolerance = max(0.5 * 10 ** (-dec) * 1.01, abs(actual) * 0.02)
        if _HEDGE_RE.match(figure):
            # "knapp 2,5-fach" for 2.41 is fair; "fast dreimal" for 2.41 is not.
            tolerance = max(tolerance, abs(actual) * 0.1)
        if abs(stated - actual) > tolerance:
            wrong.append({"figure": figure, "stated": stated, "actual": actual, "formula": formula})
    return wrong


# ── The check ───────────────────────────────────────────────────────────────


def results_text(tool_events: Iterable[Dict[str, Any]]) -> str:
    """The turn's data tool outputs, latest last, cut from the front to fit."""
    parts = []
    for e in tool_events or []:
        tool = str(e.get("tool") or "")
        if tool in _DATA_TOOLS_SKIP or e.get("exit_code") not in (0, None):
            continue
        out = str(e.get("output") or "").strip()
        if out:
            parts.append(out)
    text = "\n\n".join(parts)
    return text[-_MAX_RESULTS_CHARS:]


def check_numbers(
    question: str,
    answer: str,
    tool_events: List[Dict[str, Any]],
    owner: Optional[str] = None,
    endpoint: Optional[Tuple[str, str, Optional[Dict[str, str]]]] = None,
) -> Dict[str, Any]:
    started = time.time()
    visible = re.sub(r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", answer or "", flags=re.I)
    visible = re.sub(r"```[\s\S]*?```", " ", visible)
    results = results_text(tool_events)
    if not results:
        return {"gate": "numbers", "passed": True, "verdict": "no data"}
    untraced = untraced_numbers(visible, results, question)
    if not untraced:
        return {"gate": "numbers", "passed": True, "verdict": "traced", "seconds": 0.0}
    known: Set[float] = set()
    for _, values, scale in _numbers_with_scale(results):
        known |= values | _scaled(values, scale)
    try:
        from src.endpoint_resolver import resolve_endpoint
        from src.llm_core import llm_call

        url, model, headers = endpoint or resolve_endpoint("utility", owner=owner)
        if not url or not model:
            raise RuntimeError("no model configured")
        user = (
            f"Tool results:\n{results}\n\nAnswer:\n{visible.strip()[:_MAX_ANSWER_CHARS]}\n\n"
            f"Figures to map: {json.dumps(untraced[:_MAX_CHECKS], ensure_ascii=False)}"
        )
        out = llm_call(
            url,
            model,
            [{"role": "system", "content": _PROMPT}, {"role": "user", "content": user}],
            headers=headers,
            temperature=0.0,
            max_tokens=900,
            prompt_type="utility",
            enable_thinking=False,
        )
        cleaned = re.sub(r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", out or "", flags=re.I)
        start, end = cleaned.find("{"), cleaned.rfind("}")
        checks = json.loads(cleaned[start : end + 1]).get("checks") if start >= 0 else None
        if not isinstance(checks, list):
            raise ValueError("checks is not a list")
    except Exception as e:
        logger.warning("number check failed: %s", e)
        return {"gate": "numbers", "passed": True, "verdict": "error", "error": str(e)[:200]}
    wrong = judge([c for c in checks if isinstance(c, dict)], visible, known)
    return {
        "gate": "numbers",
        "passed": not wrong,
        "verdict": "wrong" if wrong else "consistent",
        "wrong": wrong,
        "untraced": untraced,
        "seconds": round(time.time() - started, 2),
    }


def number_note(
    cfg: Optional[Dict[str, Any]],
    question: str,
    answer: str,
    tool_events: List[Dict[str, Any]],
    owner: Optional[str] = None,
    endpoint: Optional[Tuple[str, str, Optional[Dict[str, str]]]] = None,
) -> str:
    """Line to append when figures don't match the data the turn fetched; else empty."""
    from src.rag_gates import gate_mode, record, run_in_shadow

    mode = gate_mode(cfg, "number_gate")
    if mode == "off" or not (answer or "").strip() or not tool_events:
        return ""
    if mode == "shadow":
        run_in_shadow(check_numbers, question, answer, tool_events, owner, endpoint)
        return ""
    verdict = record(check_numbers(question, answer, tool_events, owner, endpoint), question, mode)
    if verdict["passed"]:
        return ""
    german = re.search(r"\b(der|die|das|und|nicht|ist|ein|eine)\b", answer, re.I)
    items = []
    for w in verdict["wrong"][:5]:
        figure = f"„{w['figure']}“" if german else f'"{w["figure"]}"'
        items.append(f"{figure} ({'laut Daten' if german else 'data gives'} {_fmt(w['actual'])})")
    lead = (
        "Bitte prüfen, diese Werte passen nicht zu den abgefragten Daten"
        if german
        else "Please check, these figures don't match the data that was fetched"
    )
    return f"\n\n> ⚠️ {lead}: " + "; ".join(items)


__all__ = ["check_numbers", "evaluate", "judge", "number_note", "untraced_numbers"]
