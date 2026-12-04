"""Admin API for the subagent types in data/agents/ (src/agent_types.py).

A type is one Markdown file; the editor in Settings → AI works on that file's
text, so what an admin sees is exactly what the loader reads. Saving checks the
text with the loader's own parser and refuses what it would skip.
"""

from __future__ import annotations

import logging
import os

from fastapi import APIRouter, Body, HTTPException, Request

from core.middleware import require_admin

logger = logging.getLogger(__name__)

TEMPLATE = """---
name: {name}
description: One sentence on when the assistant should use this helper.
base: research
tools:
model: small
---
The helper's role: what it knows, which sources it uses, what its report contains.
"""


def setup_agent_types_routes() -> APIRouter:
    router = APIRouter(prefix="/api/agent-types", tags=["agent-types"])

    def _path_for(name: str):
        from src.agent_types import _NAME_RE, BUILTIN_TYPES, agents_dir

        if not _NAME_RE.match(name or "") or name in BUILTIN_TYPES:
            raise HTTPException(
                400,
                "Name: lowercase letters, digits, '-' and '_' (not research or worker).",
            )
        return agents_dir() / f"{name}.md"

    @router.get("")
    def list_types(request: Request):
        """Every file in data/agents/ with its text and whether it loads."""
        require_admin(request)
        from src import agent_types
        from src.subagents import RESEARCH_TOOLS, WORKER_TOOLS

        loaded = agent_types.custom_types()
        folder = agent_types.agents_dir()
        out = []
        try:
            files = sorted(p for p in folder.glob("*.md") if p.is_file())
        except OSError:
            files = []
        for path in files:
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as e:
                text, err = "", str(e)
            else:
                err = ""
            name = path.stem
            spec = loaded.get(name)
            out.append(
                {
                    "file": path.name,
                    "name": name,
                    "content": text,
                    "loaded": spec is not None,
                    "error": err
                    or (
                        ""
                        if spec
                        else "Not loaded: needs frontmatter with this `name` and a `description`."
                    ),
                    "tools": sorted(spec["tools"]) if spec else [],
                }
            )
        return {
            "types": out,
            "folder": str(folder),
            "template": TEMPLATE,
            "tools": {"research": sorted(RESEARCH_TOOLS), "worker": sorted(WORKER_TOOLS)},
        }

    @router.put("/{name}")
    def save_type(name: str, request: Request, body: dict = Body(...)):
        """Write a type's file after checking it the way the loader will."""
        require_admin(request)
        from src import agent_types
        from src.subagents import RESEARCH_TOOLS, WORKER_TOOLS

        content = str(body.get("content") or "")
        if len(content) > 20_000:
            raise HTTPException(400, "The file is too long (20,000 characters at most).")
        path = _path_for(name)
        spec = agent_types._parse(content, {"research": RESEARCH_TOOLS, "worker": WORKER_TOOLS})
        if spec is None:
            raise HTTPException(
                400,
                "Needs frontmatter (--- … ---) with `name` and `description`; "
                "name: lowercase, not research or worker.",
            )
        if spec["name"] != name:
            raise HTTPException(400, f"The frontmatter says name: {spec['name']}, not {name}.")
        os.makedirs(path.parent, exist_ok=True)
        tmp = path.with_suffix(".md.tmp")
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, path)
        logger.info("agent type %s saved", name)
        return {"name": name, "tools": sorted(spec["tools"]), "base": spec["base"]}

    @router.delete("/{name}")
    def delete_type(name: str, request: Request):
        require_admin(request)
        path = _path_for(name)
        try:
            path.unlink()
        except FileNotFoundError:
            raise HTTPException(404, "No such type.")
        logger.info("agent type %s deleted", name)
        return {"deleted": name}

    return router
