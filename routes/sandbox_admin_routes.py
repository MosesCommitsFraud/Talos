"""Admin view of the code sandboxes: storage per account, files, limits.

An account is a user or a project (all chats of a project share one
workspace). For each, an admin sees how much is stored and the limit, opens
the files of each chat's workspace, downloads one file or everything as a
zip, deletes files, a workspace or all of it, and sets the storage limit:
for everyone, and for single accounts.

The daemon names a workspace by the hash of its chat id; this module hashes
the account's known chat ids the same way to show chat names. A workspace
whose chat is gone shows as such.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from typing import Any, Dict, List, Optional
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import Response

from core.middleware import require_admin

logger = logging.getLogger(__name__)

_MB = 1024 * 1024


def workspace_id(chat_id: str) -> str:
    """The daemon's name for a chat's workspace (sandboxd.workspace_path)."""
    return hashlib.sha256(chat_id.encode("utf-8")).hexdigest()[:24]


def setup_sandbox_admin_routes(auth_manager, session_manager) -> APIRouter:
    router = APIRouter(prefix="/api/admin/sandboxes", tags=["admin-sandboxes"])

    def _accounts() -> List[Dict[str, Any]]:
        """Every user and every project, as sandbox accounts."""
        from src.projects import workspace_ref

        rows = [
            {
                "account": u["username"],
                "kind": "user",
                "label": u.get("display_name") or u["username"],
            }
            for u in auth_manager.list_users()
        ]
        try:
            from core.database import Project, SessionLocal

            db = SessionLocal()
            try:
                for p in db.query(Project).all():
                    rows.append(
                        {"account": workspace_ref(p.id), "kind": "project", "label": p.name}
                    )
            finally:
                db.close()
        except Exception as e:
            logger.warning("projects unavailable for the sandbox overview: %s", e)
        return rows

    def _known(account: str) -> Dict[str, Any]:
        row = next((r for r in _accounts() if r["account"] == account), None)
        if row is None:
            raise HTTPException(404, "No such user or project")
        return row

    def _workspace_names(account: str, kind: str) -> Dict[str, str]:
        """Workspace id -> chat name, for the account's chats."""
        if kind == "project":
            from src.projects import WORKSPACE_CHAT_ID

            return {workspace_id(WORKSPACE_CHAT_ID): "Projekt-Arbeitsbereich"}
        names = {}
        for sid, sess in session_manager.get_sessions_for_user(account).items():
            names[workspace_id(sid)] = getattr(sess, "name", "") or sid
        return names

    def _quota_settings() -> Dict[str, Any]:
        from src.settings import get_setting

        per = get_setting("sandbox_quota_mb", {}) or {}
        return {
            "default_mb": get_setting("sandbox_quota_default_mb", 0) or 0,
            "per_account_mb": per if isinstance(per, dict) else {},
        }

    async def _daemon(account: str):
        from src.sandbox_client import sandbox_for_async

        try:
            return await sandbox_for_async(account)
        except httpx.HTTPError as exc:
            raise HTTPException(502, f"Sandbox unavailable: {exc}") from exc

    async def _call(account: str, method: str, path: str, **kwargs) -> httpx.Response:
        base, headers = await _daemon(account)
        async with httpx.AsyncClient(
            headers=headers, timeout=httpx.Timeout(300.0, connect=15.0)
        ) as client:
            resp = await client.request(
                method, f"{base}/users/{quote(account, safe='')}{path}", **kwargs
            )
        if resp.status_code == 404:
            raise HTTPException(404, resp.json().get("detail", "Not found"))
        if resp.status_code >= 400:
            raise HTTPException(502, f"Sandbox error {resp.status_code}: {resp.text[:200]}")
        return resp

    @router.get("")
    async def overview(request: Request):
        """All accounts with stored bytes, limit and (per-account mode) state.
        Starts no sandbox: stopped ones report their volume size."""
        require_admin(request)
        from src.sandbox_client import MANAGER_URL, manager_call, quota_bytes, sandbox_enabled

        if not sandbox_enabled():
            return {"enabled": False, "accounts": [], **_quota_settings()}
        accounts = _accounts()
        mode = "per-account" if MANAGER_URL else "shared"
        if MANAGER_URL:
            try:
                listing = await asyncio.to_thread(
                    manager_call, "GET", "/sandboxes", params={"sizes": "true"}
                )
            except Exception as exc:
                raise HTTPException(502, f"Sandbox manager unavailable: {exc}") from exc
            by_account = {r["account"]: r for r in listing.get("sandboxes") or []}
            for row in accounts:
                sbx = by_account.get(row["account"])
                row["state"] = sbx.get("state") if sbx else "none"
                row["usage_bytes"] = (sbx or {}).get("home_bytes")
                row["quota_bytes"] = quota_bytes(row["account"])
        else:

            async def fill(row):
                try:
                    resp = await _call(row["account"], "GET", "/storage")
                    data = resp.json()
                    row["usage_bytes"] = data.get("usage_bytes", 0)
                except HTTPException:
                    row["usage_bytes"] = None
                row["state"] = "shared"
                row["quota_bytes"] = quota_bytes(row["account"])

            await asyncio.gather(*(fill(r) for r in accounts))
        return {"enabled": True, "mode": mode, "accounts": accounts, **_quota_settings()}

    @router.put("/settings")
    def set_default(request: Request, body: dict = Body(...)):
        """The storage limit for everyone, in MB (0 = none)."""
        require_admin(request)
        from src.settings import load_settings, save_settings

        try:
            mb = max(0, int(float(body.get("default_mb") or 0)))
        except (TypeError, ValueError):
            raise HTTPException(400, "default_mb must be a number")
        settings = dict(load_settings())
        settings["sandbox_quota_default_mb"] = mb
        save_settings(settings)
        return _quota_settings()

    @router.put("/{account:path}/quota")
    async def set_quota(account: str, request: Request, body: dict = Body(...)):
        """An account's own limit in MB; null removes it (the default applies)."""
        require_admin(request)
        _known(account)
        from src.sandbox_client import push_quota
        from src.settings import load_settings, save_settings

        raw = body.get("mb")
        settings = dict(load_settings())
        per = dict(settings.get("sandbox_quota_mb") or {})
        if raw is None or raw == "":
            per.pop(account, None)
        else:
            try:
                per[account] = max(0, int(float(raw)))
            except (TypeError, ValueError):
                raise HTTPException(400, "mb must be a number or null")
        settings["sandbox_quota_mb"] = per
        save_settings(settings)
        pushed = await asyncio.to_thread(push_quota, account)
        return {"account": account, "mb": per.get(account), "applied": pushed}

    @router.get("/{account:path}/storage")
    async def storage(account: str, request: Request):
        """Usage, limit and workspaces of one account, with chat names. Starts
        the account's sandbox if it is stopped."""
        require_admin(request)
        row = _known(account)
        data = (await _call(account, "GET", "/storage")).json()
        names = _workspace_names(account, row["kind"])
        for ws in data.get("workspaces") or []:
            ws["name"] = names.get(ws["id"], "")
            ws["orphaned"] = ws["id"] not in names
        data["workspaces"] = sorted(
            data.get("workspaces") or [], key=lambda w: -(w.get("modified") or 0)
        )
        return {**row, **data}

    @router.get("/{account:path}/files")
    async def files(account: str, workspace: str, request: Request):
        require_admin(request)
        _known(account)
        return (
            await _call(account, "GET", "/storage/files", params={"workspace": workspace})
        ).json()

    @router.get("/{account:path}/download")
    async def download(account: str, workspace: str, path: str, request: Request):
        require_admin(request)
        _known(account)
        resp = await _call(
            account, "GET", "/storage/download", params={"workspace": workspace, "path": path}
        )
        filename = path.rsplit("/", 1)[-1] or "file"
        return Response(
            content=resp.content,
            media_type=resp.headers.get("content-type", "application/octet-stream"),
            headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}"},
        )

    @router.get("/{account:path}/zip")
    async def zip_all(account: str, request: Request, workspace: str = ""):
        require_admin(request)
        _known(account)
        params = {"workspace": workspace} if workspace else {}
        resp = await _call(account, "GET", "/storage/zip", params=params)
        label = workspace or "alle"
        safe = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in account)
        return Response(
            content=resp.content,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="sandbox-{safe}-{label}.zip"'},
        )

    @router.delete("/{account:path}/storage")
    async def delete(
        account: str, request: Request, workspace: str = "", path: str = ""
    ) -> Optional[Dict[str, Any]]:
        """One file, one workspace, or (neither given) everything of the account."""
        require_admin(request)
        _known(account)
        params = {k: v for k, v in (("workspace", workspace), ("path", path)) if v}
        return (await _call(account, "DELETE", "/storage", params=params)).json()

    return router
