"""Subagent types an admin defines as Markdown files, next to research/worker.

`delegate` (src/subagents.py) knows two built-in types: `research` (lookups)
and `worker` (lookups plus files and code in the chat's sandbox). A company
often has a kind of helper it needs again and again, say a controlling analyst
who knows the reporting tables and the house rules for figures. Like
opencode, Qwen Code and Claude Code, such a helper is one file:

    data/agents/controlling-analyst.md
    ---
    name: controlling-analyst
    description: Answers questions on cost centres and monthly figures from the ERP database.
    base: research
    tools: query_sql, search_knowledge, read_knowledge
    model: large
    ---
    You work for the controlling team. Figures come from the ERP database ...

* ``description`` tells the main assistant when to pick the type; it is listed
  in the `delegate` tool.
* ``base`` (research or worker, default research) decides the built-in
  instructions and, unless ``tools`` narrows them, the tools.
* ``tools`` (optional, comma-separated) is a subset of what the base allows;
  names the base does not allow are ignored. A worker type can list
  ``read_skill`` to use the skill library.
* ``model`` (optional, small or large) is the default size; a task can still
  ask for the other one.
* The body is added to the subagent's instructions.

A type never gets `delegate` itself, like the built-ins. Files are re-read when
they change; a file that cannot be read is skipped with a log line.
"""

from __future__ import annotations

import logging
import os
import re
import threading
from pathlib import Path
from typing import Dict, Iterable, List, Optional

logger = logging.getLogger(__name__)

BUILTIN_TYPES = ("research", "worker")
_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_FM_RE = re.compile(r"\A\s*---\s*\n(.*?)\n---\s*(?:\n|\Z)", re.S)
_FM_FIELD_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$")
_MAX_INSTRUCTIONS = 8000
_MAX_DESCRIPTION = 400

_lock = threading.Lock()
_cache: Dict[str, object] = {"sig": None, "types": {}}


def agents_dir() -> Path:
    from src.constants import DATA_DIR

    return Path(DATA_DIR) / "agents"


def _parse(text: str, allowed_by_base: Dict[str, frozenset]) -> Optional[dict]:
    m = _FM_RE.match(text or "")
    if not m:
        return None
    fields: Dict[str, str] = {}
    for line in m.group(1).splitlines():
        fm = _FM_FIELD_RE.match(line.strip())
        if fm:
            fields[fm.group(1).lower()] = fm.group(2).strip().strip("'\"")
    name = fields.get("name", "").strip().lower()
    description = " ".join(fields.get("description", "").split())
    if not _NAME_RE.match(name) or name in BUILTIN_TYPES or not description:
        return None
    base = fields.get("base", "research").strip().lower()
    if base not in BUILTIN_TYPES:
        base = "research"
    allowed = allowed_by_base[base]
    listed = [t.strip() for t in fields.get("tools", "").replace(";", ",").split(",")]
    listed = [t for t in listed if t]
    tools = frozenset(t for t in listed if t in allowed) if listed else allowed
    model = fields.get("model", "").strip().lower()
    return {
        "name": name,
        "description": description[:_MAX_DESCRIPTION],
        "base": base,
        "tools": tools or allowed,
        "model": model if model in ("small", "large") else "",
        "instructions": text[m.end() :].strip()[:_MAX_INSTRUCTIONS],
    }


def custom_types() -> Dict[str, dict]:
    """The admin-defined types by name, re-read when a file changes."""
    from src.subagents import RESEARCH_TOOLS, WORKER_TOOLS

    folder = agents_dir()
    try:
        entries = sorted(p for p in folder.glob("*.md") if p.is_file())
        sig = tuple((p.name, p.stat().st_mtime_ns, p.stat().st_size) for p in entries)
    except OSError:
        return {}
    with _lock:
        if _cache["sig"] == sig:
            return dict(_cache["types"])  # type: ignore[arg-type]
    allowed = {"research": RESEARCH_TOOLS, "worker": WORKER_TOOLS}
    types: Dict[str, dict] = {}
    for path in entries:
        try:
            parsed = _parse(path.read_text(encoding="utf-8"), allowed)
        except (OSError, UnicodeDecodeError) as e:
            logger.warning("agent type %s unreadable: %s", path.name, e)
            continue
        if parsed is None:
            logger.warning(
                "agent type %s skipped: needs frontmatter with a lowercase `name` "
                "(not research/worker) and a `description`",
                path.name,
            )
            continue
        types.setdefault(parsed["name"], parsed)
    with _lock:
        _cache["sig"] = sig
        _cache["types"] = types
    return dict(types)


def type_names() -> List[str]:
    return list(BUILTIN_TYPES) + sorted(custom_types())


def delegate_schema(schema: Dict) -> Dict:
    """The `delegate` schema with the custom types offered in `type`. Returned
    unchanged (same object) when there are none, so the tool list, and with it
    the prompt cache, only changes when an admin changes the types."""
    custom = custom_types()
    if not custom:
        return schema
    function = dict(schema.get("function") or {})
    params = dict(function.get("parameters") or {})
    props = dict(params.get("properties") or {})
    tasks = dict(props.get("tasks") or {})
    items = dict(tasks.get("items") or {})
    item_props = dict(items.get("properties") or {})
    type_prop = dict(item_props.get("type") or {})
    type_prop["enum"] = type_names()
    listing = "; ".join(f"{t['name']}: {t['description']}" for _, t in sorted(custom.items()))
    type_prop["description"] = (
        str(type_prop.get("description") or "research (default) or worker (files + code).")
        + f" Types set up for this installation: {listing}"
    )
    item_props["type"] = type_prop
    items["properties"] = item_props
    tasks["items"] = items
    props["tasks"] = tasks
    params["properties"] = props
    function["parameters"] = params
    return {**schema, "function": function}


def with_custom_types(schemas: Iterable[Dict]) -> List[Dict]:
    """`schemas` with the delegate schema extended by the custom types."""
    out = []
    for schema in schemas:
        if (schema.get("function") or {}).get("name") == "delegate":
            schema = delegate_schema(schema)
        out.append(schema)
    return out


def ensure_dir() -> None:
    """Create data/agents so an admin finds where the files go."""
    try:
        os.makedirs(agents_dir(), exist_ok=True)
    except OSError:
        pass
