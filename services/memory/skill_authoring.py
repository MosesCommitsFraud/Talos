# services/memory/skill_authoring.py
"""Drafting a shared skill from a brief, for the skill editor on the Customize page.

The editor collects what a domain expert knows about a task — goal, triggers,
non-triggers, inputs, steps, output, an example, pitfalls — and turns it into a
SKILL.md in the Talos skill layout (the same one `system_skills/skill-creator`
teaches the agent). The editor builds a plain draft itself; this module is the
"write it out properly" step: one model call that turns notes into concrete
instructions and a description that triggers, keeping the user's facts.
"""

from __future__ import annotations

import logging
import re
from typing import Dict, Optional

logger = logging.getLogger(__name__)

# The brief's fields, in the order the editor shows them. Everything is free
# text; none is required on its own, but the draft needs something to go on.
BRIEF_FIELDS = (
    "name",
    "goal",
    "triggers",
    "not_for",
    "inputs",
    "steps",
    "output",
    "example",
    "pitfalls",
)

# Labels for the brief as the model reads it.
_FIELD_LABELS = {
    "name": "Name",
    "goal": "Goal (what the skill lets the assistant do)",
    "triggers": "When to use (requests, phrasings, file types)",
    "not_for": "When NOT to use (neighbouring tasks)",
    "inputs": "Inputs (what the user provides, data sources)",
    "steps": "Procedure (the steps an expert takes)",
    "output": "Output (format, required contents)",
    "example": "Example (a request and a good result)",
    "pitfalls": "Pitfalls (what goes wrong, how to notice)",
}

# Headings of the Talos skill layout, per body language. Kept in step with
# web/src/components/skills/skillTemplate.ts and the skill-creator system skill.
SECTION_HEADINGS = {
    "de": (
        "Ziel",
        "Wann einsetzen",
        "Wann nicht",
        "Eingaben",
        "Vorgehen",
        "Ergebnis",
        "Beispiel",
        "Fallstricke",
    ),
    "en": (
        "Goal",
        "When to use",
        "When not to use",
        "Inputs",
        "Procedure",
        "Output",
        "Example",
        "Pitfalls",
    ),
}

MAX_BRIEF_FIELD_CHARS = 8000
MAX_CURRENT_CHARS = 60_000


def _system_prompt(lang: str) -> str:
    headings = SECTION_HEADINGS.get(lang, SECTION_HEADINGS["en"])
    body_lang = "German" if lang == "de" else "English"
    sections = "\n".join(f"## {h}" for h in headings)
    return (
        "You write SKILL.md files for Talos, an AI assistant for companies. A skill teaches "
        "the assistant a procedure for a class of tasks; another model will follow it later "
        "without the author present.\n\n"
        "Format — output exactly one document:\n"
        "---\n"
        "name: <kebab-case name>\n"
        'description: "<What it does, one sentence>. Use when <triggers, phrasings, file '
        'types>. Do NOT use for <neighbouring tasks>."\n'
        "---\n\n"
        "# <Title>\n\n"
        f"{sections}\n\n"
        "Rules:\n"
        "- The description is the only thing the model sees when choosing a skill: make it "
        "dense and explicit about triggers and non-triggers, and include the phrasings users "
        "type, in German and English. One or two sentences, at most ~600 characters, in "
        "double quotes, no line breaks.\n"
        f"- Write the body in {body_lang}. Use the headings above in that order; drop a "
        "section that has nothing concrete to say instead of filling it with generalities.\n"
        "- Procedure: numbered steps, each concrete enough to act on. Explain the reason "
        "behind a rule instead of shouting it.\n"
        "- Keep every fact, number, name, threshold and source the author gave. Do not invent "
        "company facts, data sources or tools; where the author left a real gap, write a short "
        "`TODO:` line instead of guessing.\n"
        "- Example: keep it realistic and short.\n"
        "- Lean: under ~200 lines; cut anything that does not change what the assistant does.\n"
        "Output ONLY the SKILL.md — no code fences, no commentary before or after."
    )


def build_messages(
    brief: Optional[Dict[str, str]],
    current: str = "",
    instruction: str = "",
    lang: str = "de",
) -> list:
    """The chat messages for one drafting call."""
    parts = []
    brief = brief or {}
    lines = []
    for key in BRIEF_FIELDS:
        val = str(brief.get(key) or "").strip()[:MAX_BRIEF_FIELD_CHARS]
        if val:
            lines.append(f"### {_FIELD_LABELS[key]}\n{val}")
    if lines:
        parts.append("=== BRIEF FROM THE AUTHOR ===\n" + "\n\n".join(lines))
    current = (current or "").strip()[:MAX_CURRENT_CHARS]
    if current:
        parts.append("=== CURRENT SKILL.md (improve it; keep what is right) ===\n" + current)
    instruction = (instruction or "").strip()[:MAX_BRIEF_FIELD_CHARS]
    if instruction:
        parts.append("=== WHAT THE AUTHOR WANTS CHANGED ===\n" + instruction)
    if not parts:
        raise ValueError("Nothing to draft from: fill in the brief or the SKILL.md first.")
    return [
        {"role": "system", "content": _system_prompt(lang)},
        {"role": "user", "content": "\n\n".join(parts)},
    ]


def extract_skill_md(raw: str) -> str:
    """The SKILL.md out of a model answer: reasoning blocks and code fences
    removed, and anything before the last frontmatter document dropped (some
    models echo the old skill or prepend analysis)."""
    text = re.sub(r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", raw or "", flags=re.I)
    text = re.sub(r"<think(?:ing)?>[\s\S]*$", "", text, flags=re.I)
    text = re.sub(r"</think(?:ing)?>", "", text, flags=re.I).strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    starts = list(re.finditer(r"(?m)^---\s*\n(?=[\s\S]*?^name\s*:)", text))
    if starts:
        text = text[starts[-1].start() :].strip()
    # A fence opened before the document (after some prose) leaves its closing
    # line at the end; an odd count of fence lines means that one is stray.
    if len(re.findall(r"(?m)^```", text)) % 2 == 1 and re.search(r"\n```\s*$", text):
        text = re.sub(r"\n```\s*$", "", text).rstrip()
    return text


def force_name(md: str, name: str) -> str:
    """Set the frontmatter `name` to the one the author chose: the name is the
    skill's identity, a model must not rename it while rewording."""
    from services.memory.skill_format import slugify

    # Umlauts spelled out, as the editor shows the name (angebot-pruefen).
    spelled = (name or "").lower()
    for a, b in (("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("ß", "ss")):
        spelled = spelled.replace(a, b)
    slug = slugify(spelled, fallback="")
    if not slug:
        return md
    m = re.match(r"\A(\s*---\s*\n)(.*?)(\n---)", md, re.S)
    if not m:
        return md
    head = m.group(2)
    if re.search(r"(?m)^name\s*:", head):
        head = re.sub(r"(?m)^name\s*:.*$", f"name: {slug}", head, count=1)
    else:
        head = f"name: {slug}\n{head}"
    return md[: m.start(2)] + head + md[m.end(2) :]


async def draft_skill(
    brief: Optional[Dict[str, str]],
    current: str = "",
    instruction: str = "",
    lang: str = "de",
    owner: Optional[str] = None,
) -> str:
    """Write a SKILL.md from a brief (and/or improve an existing draft) with the
    default chat model. Returns the validated markdown; raises ValueError when
    there is nothing to draft from, no model, or the answer is not a skill."""
    from services.memory.shared_skills import parse_frontmatter
    from src.endpoint_resolver import resolve_endpoint
    from src.llm_core import llm_call_async

    messages = build_messages(brief, current, instruction, lang)
    url, model, headers = resolve_endpoint("default", owner=owner)
    if not url or not model:
        raise ValueError("No model configured — set a Default model in Settings.")
    raw = await llm_call_async(
        url,
        model,
        messages,
        temperature=0.3,
        max_tokens=8192,
        headers=headers,
        timeout=240,
    )
    md = extract_skill_md(raw)
    wanted = str((brief or {}).get("name") or "").strip()
    if not wanted and current:
        try:
            wanted = parse_frontmatter(current)["name"]
        except ValueError:
            wanted = ""
    if wanted:
        md = force_name(md, wanted)
    try:
        parse_frontmatter(md)
    except ValueError as e:
        logger.warning("Skill draft was not a usable SKILL.md: %s", e)
        raise ValueError(f"The model did not return a usable SKILL.md ({e}). Try again.")
    return md + "\n"


# ── Trigger test ─────────────────────────────────────────────────────────────
# A skill is only as good as its description: the agent sees nothing else when
# it decides whether to load it. The test puts the draft's description among
# the library's enabled skills and asks the model, request by request, which
# skill it would load — the way the agent meets it in a real turn.

_TRIGGER_SYSTEM = (
    "You route user requests to skills. A skill is a set of instructions the "
    "assistant can load before answering. You see each skill's name and "
    "description, then one user request. Answer with exactly the name of the one "
    "skill that should be loaded for this request, or `none` if no skill fits. "
    "Answer with the name only, nothing else."
)

MAX_TRIGGER_PROMPTS = 12


def _trigger_messages(skills: list, request: str) -> list:
    listing = "\n".join(f"- {s['name']}: {s['description']}" for s in skills)
    return [
        {"role": "system", "content": _TRIGGER_SYSTEM},
        {"role": "user", "content": f"Skills:\n{listing}\n\nRequest:\n{request}"},
    ]


def _picked_name(raw: str, names: set) -> Optional[str]:
    text = re.sub(r"<think>.*?</think>", "", raw or "", flags=re.S).strip().strip("`'\". ")
    low = text.lower()
    if low in names:
        return low
    # Models sometimes wrap the name in a sentence; take the first known name.
    for n in sorted(names, key=len, reverse=True):
        if re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", low):
            return n
    return None


async def test_triggers(
    name: str,
    description: str,
    should: list,
    should_not: list,
    owner: Optional[str] = None,
) -> list:
    """Ask the utility model, for each sample request, which skill it would
    load. Returns one dict per request: prompt, expected (bool), picked
    (skill name or None), ok."""
    import asyncio

    from services.memory.shared_skills import list_skills
    from services.memory.skill_format import slugify
    from src.endpoint_resolver import resolve_endpoint
    from src.llm_core import llm_call_async

    slug = slugify(name or "", fallback="")
    if not slug or not (description or "").strip():
        raise ValueError("The skill needs a name and a description to test.")
    cases = [(p.strip(), True) for p in should if p and p.strip()]
    cases += [(p.strip(), False) for p in should_not if p and p.strip()]
    cases = cases[:MAX_TRIGGER_PROMPTS]
    if not cases:
        raise ValueError("Add at least one sample request.")

    others = [
        {"name": s["name"], "description": (s.get("description") or "")[:600]}
        for s in list_skills()
        if s.get("enabled") and s["name"] != slug
    ]
    skills = others + [{"name": slug, "description": description.strip()[:1200]}]
    names = {s["name"].lower() for s in skills}

    url, model, headers = resolve_endpoint("utility", owner=owner)
    if not url or not model:
        url, model, headers = resolve_endpoint("default", owner=owner)
    if not url or not model:
        raise ValueError("No model configured — set a Default model in Settings.")

    sem = asyncio.Semaphore(4)

    async def one(prompt: str, expected: bool) -> dict:
        async with sem:
            try:
                raw = await llm_call_async(
                    url,
                    model,
                    _trigger_messages(skills, prompt),
                    temperature=0,
                    max_tokens=64,
                    headers=headers,
                    timeout=60,
                )
            except Exception as e:  # one failed call must not sink the rest
                logger.warning("Trigger test call failed: %s", e)
                return {
                    "prompt": prompt,
                    "expected": expected,
                    "picked": None,
                    "ok": False,
                    "error": str(e),
                }
        picked = _picked_name(raw, names)
        hit = picked == slug
        return {"prompt": prompt, "expected": expected, "picked": picked, "ok": hit == expected}

    return list(await asyncio.gather(*(one(p, e) for p, e in cases)))
