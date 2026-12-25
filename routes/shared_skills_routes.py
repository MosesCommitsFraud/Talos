# routes/shared_skills_routes.py
"""REST API for shared skills (Claude-style SKILL.md files).

The skill library is administered: only admins upload, delete, or switch a
skill on. Enabling is global — an enabled skill is what every user's agent
context advertises for `read_skill`.
"""

import logging
import os
from typing import Dict, List, Optional

from fastapi import APIRouter, File, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel

from services.memory import shared_skills
from src.auth_helpers import get_current_user

logger = logging.getLogger(__name__)


class SkillUploadRequest(BaseModel):
    content: str
    # From the skill editor: text files to write (path -> text) or remove
    # (path -> null) next to the SKILL.md; other stored files stay. `source`
    # is the skill's name before a rename, whose files carry over.
    files: Optional[Dict[str, Optional[str]]] = None
    source: Optional[str] = None


class TriggerTestRequest(BaseModel):
    name: str
    description: str
    should: List[str] = []
    should_not: List[str] = []


class SkillToggleRequest(BaseModel):
    enabled: bool


class SkillDraftRequest(BaseModel):
    # The editor's brief (goal, triggers, not_for, inputs, steps, output,
    # example, pitfalls, name), the SKILL.md as it stands, and what to change.
    brief: dict = {}
    content: str = ""
    instruction: str = ""
    endpoint_id: str = ""
    model: str = ""
    web_search: bool = False
    lang: str = "de"


def _is_admin(request: Request) -> bool:
    if os.getenv("AUTH_ENABLED", "true").lower() == "false":
        return True
    auth_mgr = getattr(request.app.state, "auth_manager", None)
    user = get_current_user(request)
    try:
        return bool(auth_mgr and user and auth_mgr.is_admin(user))
    except Exception:
        return False


def _require_admin(request: Request) -> Optional[str]:
    """Admin-only gate for every write on the shared skill library."""
    if not _is_admin(request):
        raise HTTPException(403, "Only admins can manage the skill library.")
    return get_current_user(request)


def setup_shared_skills_routes() -> APIRouter:
    router = APIRouter(prefix="/api/shared-skills", tags=["shared-skills"])

    @router.get("")
    async def list_skills(request: Request):
        user: Optional[str] = get_current_user(request)
        is_admin = _is_admin(request)
        out = []
        for s in shared_skills.list_skills():
            s["mine"] = user is None or s.get("uploaded_by") == user
            out.append(s)
        return {"skills": out, "count": len(out), "can_manage": is_admin}

    @router.post("")
    async def upload_skill(request: Request, body: SkillUploadRequest):
        user = _require_admin(request)
        try:
            bundle = None
            if body.files is not None or body.source:
                name = shared_skills.parse_frontmatter(body.content)["name"]
                bundle = shared_skills.merged_bundle(body.source or name, body.files or {})
            meta = shared_skills.save_skill(body.content, uploader=user, bundle_files=bundle)
        except PermissionError as e:
            raise HTTPException(403, str(e))
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {"ok": True, "skill": meta}

    @router.post("/draft")
    async def draft_skill(request: Request, body: SkillDraftRequest):
        """Write out a SKILL.md from the skill editor's brief (and/or improve the
        draft it holds) with the selected or default model. Nothing is saved: the editor
        shows the result for the author to check, then saves it as usual."""
        user = _require_admin(request)
        from services.memory import skill_authoring

        brief = {
            k: str(v)
            for k, v in (body.brief or {}).items()
            if k in skill_authoring.BRIEF_FIELDS and v is not None
        }
        lang = "de" if (body.lang or "").lower().startswith("de") else "en"
        research = {} if body.web_search else None
        try:
            content = await skill_authoring.draft_skill(
                brief,
                body.content,
                body.instruction,
                lang,
                owner=user,
                endpoint_id=body.endpoint_id,
                selected_model=body.model,
                research=research,
            )
        except ValueError as e:
            raise HTTPException(400, str(e))
        except HTTPException:
            raise
        except Exception as e:
            logger.warning("Skill draft failed: %s", e)
            raise HTTPException(502, f"The model could not write the draft: {e}")
        return {"content": content, "research": research}

    @router.post("/trigger-test")
    async def trigger_test(request: Request, body: TriggerTestRequest):
        """Would the agent load this skill for these requests? The draft's
        description goes among the enabled skills and the utility model picks,
        request by request. Nothing is saved."""
        user = _require_admin(request)
        from services.memory import skill_authoring

        try:
            results = await skill_authoring.test_triggers(
                body.name, body.description, body.should, body.should_not, owner=user
            )
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {"results": results}

    @router.get("/{name}/files/{path:path}")
    async def get_skill_file(name: str, path: str, request: Request):
        """One bundled file, as text when it is text."""
        data = shared_skills.get_skill_file(name, path)
        if data is None:
            raise HTTPException(404, "File not found")
        try:
            return {"path": path, "text": data.decode("utf-8"), "binary": False, "size": len(data)}
        except UnicodeDecodeError:
            return {"path": path, "text": None, "binary": True, "size": len(data)}

    @router.post("/upload")
    async def upload_skill_file(request: Request, file: UploadFile = File(...)):
        """Multipart upload: a single SKILL.md, or a .zip bundle whose root
        (or single top-level folder) contains SKILL.md plus references/scripts."""
        user = _require_admin(request)
        data = await file.read()
        fname = (file.filename or "").lower()
        try:
            if fname.endswith(".zip"):
                meta = shared_skills.save_bundle(data, uploader=user)
            else:
                meta = shared_skills.save_skill(data.decode("utf-8"), uploader=user)
        except PermissionError as e:
            raise HTTPException(403, str(e))
        except UnicodeDecodeError:
            raise HTTPException(400, "Skill file must be UTF-8 markdown (or a .zip bundle).")
        except ValueError as e:
            raise HTTPException(400, str(e))
        # A fresh upload stays OFF: rolling it out to every user is a separate,
        # deliberate flip of the switch next to it.
        return {"ok": True, "skill": meta}

    @router.get("/{name}")
    async def get_skill(name: str, request: Request):
        skill = shared_skills.get_skill(name)
        if skill is None:
            raise HTTPException(404, "Skill not found")
        return skill

    @router.get("/{name}/download")
    async def download_skill(name: str, request: Request):
        """The whole skill as a zip (`<name>/SKILL.md` + references/scripts),
        in the same layout the bundle upload accepts."""
        exported = shared_skills.export_bundle(name)
        if exported is None:
            raise HTTPException(404, "Skill not found")
        skill_name, data = exported
        return Response(
            content=data,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{skill_name}.zip"'},
        )

    @router.delete("/{name}")
    async def delete_skill(name: str, request: Request):
        user = _require_admin(request)
        try:
            ok = shared_skills.delete_skill(name, user, is_admin=True)
        except PermissionError as e:
            raise HTTPException(403, str(e))
        if not ok:
            raise HTTPException(404, "Skill not found")
        return {"ok": True}

    @router.put("/{name}/enabled")
    async def toggle_skill(name: str, request: Request, body: SkillToggleRequest):
        _require_admin(request)
        if not shared_skills.set_enabled(name, body.enabled):
            raise HTTPException(404, "Skill not found")
        return {"ok": True, "name": name, "enabled": body.enabled}

    return router
