"""Language guard: repair answer lines that slipped into another script.

Some models drop words in another writing system into an otherwise German (or
English, …) answer: "Рот" for "Rot", a Chinese word in the middle of a
sentence. In the K5 model test (Qwen4-35B-A3B) this happened in about 30 of 73
answers; the model's own sampling settings were not the cause.

The check is about scripts, not languages, so it needs no list of models or
languages: a line is suspect when it holds letters of a script (Han, Cyrillic,
Arabic, …) that the user's own message does not use. Latin, Greek (formulas),
digits and symbols never count. Code blocks, inline code and links are left
out, since identifiers and URLs may legitimately be in any script.

Suspect lines go to the utility model, which rewrites only the stray words in
the language of the surrounding text. A rewrite is used only when it no longer
holds the stray script, keeps every number and stays about as long as the
line; otherwise the line stays as it was. Any failure leaves the answer alone.
"""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from typing import Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

_MAX_LINES = 12
_MAX_LINE_CHARS = 1500

# Scripts that count as "foreign" when the user's message doesn't use them.
# Greek is left out on purpose: α, Δ, σ, μ are everyday symbols in formulas.
_SCRIPTS = (
    "CJK",
    "HIRAGANA",
    "KATAKANA",
    "HANGUL",
    "CYRILLIC",
    "ARABIC",
    "HEBREW",
    "THAI",
    "DEVANAGARI",
    "BENGALI",
    "TAMIL",
    "GEORGIAN",
    "ARMENIAN",
    "ETHIOPIC",
)

_FENCE_RE = re.compile(r"^\s*(```|~~~)")
_INLINE_CODE_RE = re.compile(r"`[^`]*`")
_LINK_RE = re.compile(r"\]\([^)]*\)|https?://\S+")
_NUMBER_RE = re.compile(r"\d+(?:[.,]\d+)*")

_PROMPT = (
    "Each line below is from an answer written in {language}. Some words in it slipped "
    "into another writing system by mistake. Rewrite each line so that those words are "
    "in {language}, with the meaning they have in context. Change nothing else: keep "
    "every other word, all numbers, Markdown, punctuation and line structure exactly. "
    "If the foreign text is clearly intended (a quoted name, a requested translation), "
    "return the line unchanged. Reply with JSON only: "
    '{{"lines": ["rewritten line 1", "rewritten line 2", ...]}}, same count and order.'
)


def _script(ch: str) -> Optional[str]:
    if ch.isascii() or not ch.isalpha():
        return None
    try:
        name = unicodedata.name(ch)
    except ValueError:
        return None
    for script in _SCRIPTS:
        if name.startswith(script):
            return script
    return None


def scripts_in(text: str) -> set:
    return {s for s in (_script(c) for c in text or "") if s}


def _prose(line: str) -> str:
    return _LINK_RE.sub(" ", _INLINE_CODE_RE.sub(" ", line))


def stray_lines(answer: str, user_text: str) -> List[str]:
    """Distinct answer lines holding a script the user's message doesn't use."""
    allowed = scripts_in(user_text)
    out: List[str] = []
    in_code = False
    for line in (answer or "").split("\n"):
        if _FENCE_RE.match(line):
            in_code = not in_code
            continue
        if in_code or not line.strip() or len(line) > _MAX_LINE_CHARS:
            continue
        if scripts_in(_prose(line)) - allowed and line not in out:
            out.append(line)
        if len(out) >= _MAX_LINES:
            break
    return out


def _language_of(text: str) -> str:
    """A name for the answer's language the helper understands. Only needs to
    be roughly right: the helper sees the line itself too."""
    words = re.findall(r"[A-Za-zÄÖÜäöüß]+", text or "")
    low = {w.lower() for w in words}
    german = {"der", "die", "das", "und", "nicht", "ist", "ein", "eine", "mit", "für", "auf"}
    english = {"the", "and", "is", "of", "to", "with", "for", "not", "this", "that"}
    if len(low & german) >= len(low & english) and low & german:
        return "German"
    if low & english:
        return "English"
    return "the language of the surrounding text"


def _acceptable(old: str, new: str, allowed: set) -> bool:
    if not new or new == old:
        return False
    if scripts_in(_prose(new)) - allowed:
        return False
    if sorted(_NUMBER_RE.findall(old)) != sorted(_NUMBER_RE.findall(new)):
        return False
    return 0.5 <= len(new) / max(1, len(old)) <= 2.0


def repair_patches(
    answer: str,
    user_text: str,
    owner: Optional[str] = None,
    endpoint: Optional[Tuple[str, str, Optional[Dict[str, str]]]] = None,
) -> List[Tuple[str, str]]:
    """(old_line, new_line) pairs for lines that slipped into another script.

    Empty when nothing is wrong, the guard is off, no helper model is set up or
    anything fails: the answer as written always stays possible.
    """
    if not enabled():
        return []
    lines = stray_lines(answer, user_text)
    if not lines:
        return []
    allowed = scripts_in(user_text)
    try:
        from src.endpoint_resolver import resolve_endpoint
        from src.llm_core import llm_call

        url, model, headers = endpoint or resolve_endpoint("utility", owner=owner)
        if not url or not model:
            return []
        user = json.dumps({"lines": lines}, ensure_ascii=False)
        out = llm_call(
            url,
            model,
            [
                {"role": "system", "content": _PROMPT.format(language=_language_of(answer))},
                {"role": "user", "content": user},
            ],
            headers=headers,
            temperature=0.0,
            max_tokens=min(4000, 200 + sum(len(x) for x in lines)),
            prompt_type="utility",
            enable_thinking=False,
        )
        cleaned = re.sub(r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", out or "", flags=re.I)
        start, end = cleaned.find("{"), cleaned.rfind("}")
        fixed = json.loads(cleaned[start : end + 1]).get("lines") if start >= 0 else None
    except Exception as e:
        logger.warning("language guard: repair failed: %s", e)
        return []
    if not isinstance(fixed, list) or len(fixed) != len(lines):
        logger.info("language guard: helper returned %s lines for %s", len(fixed or []), len(lines))
        return []
    patches = [
        (old, str(new)) for old, new in zip(lines, fixed) if _acceptable(old, str(new), allowed)
    ]
    logger.info("language guard: %d of %d stray lines repaired", len(patches), len(lines))
    return patches


def enabled() -> bool:
    try:
        from src.settings import get_setting

        return bool(get_setting("language_guard", True))
    except Exception:
        return True


__all__ = ["repair_patches", "scripts_in", "stray_lines"]
