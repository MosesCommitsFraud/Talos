import asyncio
import os
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from core.branding import get_brand

SANDBOX_URL = os.getenv("TALOS_SANDBOX_URL", "http://talos-sandbox:7800").rstrip("/")
# Timeout for quick control-plane calls (file ops, ensure, etc.). Code execution
# is NOT bounded by this — see exec_in_sandbox, which uses no read timeout so a
# long-running bash/python job is never cut off client-side.
SANDBOX_TIMEOUT = float(os.getenv("TALOS_SANDBOX_EXEC_TIMEOUT_SECONDS", "180"))

# Shared-secret header sent on every sandbox call (matches the daemon's
# TALOS_SANDBOX_KEY). Empty when unset → no header, daemon auth disabled.
_SANDBOX_KEY = os.getenv("TALOS_SANDBOX_KEY", "").strip()
# The branding profile's dashboard theme rides along on every call, so
# talos_dash.py in the sandbox draws dashboards in this deployment's look
# (sandbox/sandboxd.py _note_dashboard_theme).
_THEME_HEADERS = {"X-Talos-Dashboard-Theme": get_brand().dashboard_theme}
_SANDBOX_HEADERS = {
    **_THEME_HEADERS,
    **({"X-Talos-Sandbox-Key": _SANDBOX_KEY} if _SANDBOX_KEY else {}),
}


# One sandbox container per sandbox account (a user, a project, an MCP session),
# started by the sandbox manager (sandbox/manager.py), when its address is set.
# Unset: the single shared sandbox at SANDBOX_URL, as before.
MANAGER_URL = os.getenv("TALOS_SANDBOX_MANAGER_URL", "").strip().rstrip("/")
_MANAGER_KEY = os.getenv("TALOS_SANDBOX_MANAGER_KEY", "").strip()
_MANAGER_HEADERS = {"X-Talos-Sandbox-Manager-Key": _MANAGER_KEY} if _MANAGER_KEY else {}
# How long a resolved sandbox is used without asking the manager again. Each
# ask also tells the manager the sandbox is in use (its idle timer is minutes).
_RESOLVE_TTL = 30.0
# First start of a sandbox: create the container, run the image's setup, wait
# for the daemon.
_ENSURE_TIMEOUT = float(os.getenv("TALOS_SANDBOX_START_WAIT", "180")) + 20
_resolved: dict[str, tuple[float, str, dict[str, str]]] = {}
_resolve_lock = threading.Lock()
_async_locks: dict[str, asyncio.Lock] = {}


# What quota was last sent to which account's daemon, keyed by (base, account),
# so a recreated sandbox gets it again.
_quota_sent: dict[tuple[str, str], int] = {}


def quota_bytes(account: str) -> int:
    """The storage limit for an account: its own, else the default. 0 = none."""
    try:
        from src.settings import get_setting

        per = get_setting("sandbox_quota_mb", {}) or {}
        mb = per.get(account) if isinstance(per, dict) else None
        if mb is None:
            mb = get_setting("sandbox_quota_default_mb", 0) or 0
        return max(0, int(float(mb) * 1024 * 1024))
    except (TypeError, ValueError):
        return 0
    except Exception:
        return 0


async def _sync_quota(account: str, base: str, headers: dict[str, str]) -> None:
    """Send the account's quota to its daemon when it changed. Best-effort: a
    daemon without the route (older image) just has no limit."""
    want = quota_bytes(account)
    if _quota_sent.get((base, account)) == want:
        return
    try:
        async with httpx.AsyncClient(
            headers=headers, timeout=httpx.Timeout(10.0, connect=5.0)
        ) as c:
            resp = await c.put(
                f"{base}/users/{quote(account, safe='')}/quota", json={"bytes": want}
            )
            if resp.status_code < 400:
                _quota_sent[(base, account)] = want
    except Exception:
        pass


def push_quota(account: str) -> bool:
    """Send an account's quota now (after an admin changed it)."""
    want = quota_bytes(account)
    try:
        base, headers = sandbox_for(account)
        with httpx.Client(headers=headers, timeout=httpx.Timeout(15.0, connect=5.0)) as c:
            resp = c.put(f"{base}/users/{quote(account, safe='')}/quota", json={"bytes": want})
            resp.raise_for_status()
        _quota_sent[(base, account)] = want
        return True
    except Exception:
        return False


def per_account_sandboxes() -> bool:
    return bool(MANAGER_URL)


def _cached(account: str) -> tuple[str, dict[str, str]] | None:
    hit = _resolved.get(account)
    if hit and time.monotonic() - hit[0] < _RESOLVE_TTL:
        return hit[1], hit[2]
    return None


def _remember(account: str, data: dict[str, Any]) -> tuple[str, dict[str, str]]:
    base = str(data["url"]).rstrip("/")
    headers = {**_THEME_HEADERS}
    if data.get("key"):
        headers["X-Talos-Sandbox-Key"] = str(data["key"])
    _resolved[account] = (time.monotonic(), base, headers)
    return base, headers


def forget_sandbox(account: str) -> None:
    """Drop a cached address, e.g. after the sandbox was removed."""
    _resolved.pop(account, None)


def sandbox_for(account: str) -> tuple[str, dict[str, str]]:
    """(daemon base URL, headers) of the sandbox that holds `account`."""
    if not MANAGER_URL:
        return SANDBOX_URL, _SANDBOX_HEADERS
    hit = _cached(account)
    if hit:
        return hit
    with _resolve_lock:
        hit = _cached(account)
        if hit:
            return hit
        with httpx.Client(
            headers=_MANAGER_HEADERS, timeout=httpx.Timeout(_ENSURE_TIMEOUT, connect=10.0)
        ) as client:
            resp = client.post(f"{MANAGER_URL}/sandboxes/{quote(account, safe='')}")
            resp.raise_for_status()
            return _remember(account, resp.json())


async def sandbox_for_async(account: str) -> tuple[str, dict[str, str]]:
    """sandbox_for without blocking the event loop while a sandbox starts."""
    if not MANAGER_URL:
        return SANDBOX_URL, _SANDBOX_HEADERS
    hit = _cached(account)
    if hit:
        return hit
    lock = _async_locks.setdefault(account, asyncio.Lock())
    async with lock:
        hit = _cached(account)
        if hit:
            return hit
        async with httpx.AsyncClient(
            headers=_MANAGER_HEADERS, timeout=httpx.Timeout(_ENSURE_TIMEOUT, connect=10.0)
        ) as client:
            resp = await client.post(f"{MANAGER_URL}/sandboxes/{quote(account, safe='')}")
            resp.raise_for_status()
            return _remember(account, resp.json())


def remove_sandbox(account: str, *, volumes: bool = True) -> bool:
    """Remove an account's sandbox container (and its files). Only with the
    manager; the shared sandbox removes accounts through its own API."""
    if not MANAGER_URL:
        return False
    forget_sandbox(account)
    with httpx.Client(headers=_MANAGER_HEADERS, timeout=httpx.Timeout(60.0, connect=10.0)) as c:
        resp = c.delete(
            f"{MANAGER_URL}/sandboxes/{quote(account, safe='')}",
            params={"volumes": "true" if volumes else "false"},
        )
        resp.raise_for_status()
    return True


def manager_call(method: str, path: str, **kwargs) -> Any:
    """A call to the manager itself (cleanup, info, list)."""
    with httpx.Client(headers=_MANAGER_HEADERS, timeout=httpx.Timeout(60.0, connect=10.0)) as c:
        resp = c.request(method, f"{MANAGER_URL}{path}", **kwargs)
        resp.raise_for_status()
        return resp.json()


def sandbox_enabled() -> bool:
    return os.getenv("TALOS_SANDBOX_TOOLS", "true").lower() not in {"0", "false", "no", "off"}


def safe_user_id(owner: str | None) -> str:
    return owner or "anonymous"


def _workspace_path(owner: str | None, session_id: str) -> tuple[str, str]:
    """(sandbox account, daemon path) of a chat's workspace. All chats of a
    project share the project's, under a sandbox account of its own
    (src/projects.py)."""
    from src.projects import sandbox_location

    user_id, chat_id = sandbox_location(owner, session_id)
    return user_id, f"/users/{quote(user_id, safe='')}/workspaces/{quote(chat_id, safe='')}"


async def _workspace(owner: str | None, session_id: str) -> tuple[str, dict[str, str]]:
    """(workspace URL, headers): the account's sandbox, started if needed."""
    account, path = _workspace_path(owner, session_id)
    base, headers = await sandbox_for_async(account)
    await _sync_quota(account, base, headers)
    return f"{base}{path}", headers


def _workspace_sync(owner: str | None, session_id: str) -> tuple[str, dict[str, str]]:
    account, path = _workspace_path(owner, session_id)
    base, headers = sandbox_for(account)
    return f"{base}{path}", headers


def _chat_scope(session_id: str) -> dict[str, str]:
    """For the calls that run something: in a project's workspace, which chat this is,
    so each keeps its own Python kernel, working directory and recent code."""
    from src.projects import project_of_ref, project_of_session

    if project_of_ref(session_id) or not project_of_session(session_id):
        return {}
    return {"scope": session_id}


async def exec_in_sandbox(
    *,
    owner: str | None,
    session_id: str | None,
    kind: str,
    command: str = "",
    code: str = "",
    timeout: int = 120,
    edits: list[dict[str, Any]] | None = None,
    code_id: str = "",
) -> dict[str, Any]:
    if not session_id:
        raise RuntimeError("sandbox execution requires a session_id")
    # No read/write/pool timeout: a long compute or install must not be cut off.
    # Only the connect phase is bounded. The sandbox enforces its own limit via
    # the `timeout` field (0 = unlimited there too).
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(None, connect=15.0)
    ) as client:
        resp = await client.post(
            f"{url}/exec",
            params=_chat_scope(session_id),
            json={
                "kind": kind,
                "command": command,
                "code": code,
                "timeout": timeout,
                "edits": edits or [],
                "code_id": code_id,
            },
        )
        resp.raise_for_status()
        return resp.json()


async def file_tool_in_sandbox(
    *,
    owner: str | None,
    session_id: str | None,
    operation: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    if not session_id:
        raise RuntimeError("sandbox file operation requires a session_id")
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=15.0)
    ) as client:
        resp = await client.post(
            f"{url}/files/{operation}",
            json=payload,
        )
        resp.raise_for_status()
        return resp.json()


async def unpack_zip_in_sandbox(
    *,
    owner: str | None,
    session_id: str | None,
    dest: str,
    zip_bytes: bytes,
) -> dict[str, Any]:
    """Unpack a zip under the workspace-relative folder `dest`. Binary-safe,
    one request for the whole archive (a skill bundle can be dozens of files)."""
    import base64

    return await file_tool_in_sandbox(
        owner=owner,
        session_id=session_id,
        operation="unpack",
        payload={"path": dest, "zip_b64": base64.b64encode(zip_bytes).decode("ascii")},
    )


def _sandbox_filename(path: str, display_name: str | None = None) -> str:
    stored_name = Path(path).name
    return (
        Path(display_name or stored_name).name.replace("/", "_").replace("\\", "_") or stored_name
    )


async def upload_file_to_sandbox(
    *,
    owner: str | None,
    session_id: str | None,
    path: str,
    display_name: str | None = None,
) -> dict[str, Any]:
    if not session_id:
        raise RuntimeError("sandbox upload requires a session_id")
    filename = _sandbox_filename(path, display_name)
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=15.0)
    ) as client:
        with open(path, "rb") as f:
            resp = await client.post(
                f"{url}/upload",
                files={"file": (filename, f, "application/octet-stream")},
            )
        resp.raise_for_status()
        data = resp.json()
    data["sandbox_path"] = data.get("filename") or filename
    return data


async def run_cell_in_sandbox(
    *,
    owner: str | None,
    session_id: str | None,
    code: str,
    timeout: int = 0,
    edits: list[dict[str, Any]] | None = None,
    code_id: str = "",
) -> dict[str, Any]:
    """Run code in the chat's PERSISTENT Python kernel (state survives between calls)."""
    if not session_id:
        raise RuntimeError("run_cell requires a session_id")
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(None, connect=15.0)
    ) as client:
        resp = await client.post(
            f"{url}/kernel/execute",
            params=_chat_scope(session_id),
            json={"code": code, "timeout": timeout, "edits": edits or [], "code_id": code_id},
        )
        resp.raise_for_status()
        return resp.json()


def _shared_with_project(session_id: str) -> bool:
    """A project chat has no workspace of its own: deleting the chat must leave the
    project's alone. Only delete_project_workspace removes that one."""
    from src.projects import project_of_session

    return project_of_session(session_id) is not None


def delete_project_workspace(project_id: str) -> bool:
    """Delete a project's shared workspace. Best-effort, like delete_workspace."""
    from src.projects import workspace_ref

    if not sandbox_enabled():
        return False
    try:
        if MANAGER_URL:
            # The project's sandbox holds nothing but this workspace.
            return remove_sandbox(workspace_ref(project_id), volumes=True)
        url, headers = _workspace_sync(None, workspace_ref(project_id))
        with httpx.Client(headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            resp = client.delete(url)
            resp.raise_for_status()
        return True
    except Exception:
        return False


def stop_project_chat_kernel(project_id: str, session_id: str) -> bool:
    """End the Python kernel a chat has in its project's workspace, for a chat that
    leaves it or goes away. The workspace stays, and with it no one else would ever
    stop this kernel. Best-effort, like delete_workspace."""
    from src.projects import workspace_ref

    if not sandbox_enabled():
        return False
    try:
        url, headers = _workspace_sync(None, workspace_ref(project_id))
        with httpx.Client(headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            resp = client.post(f"{url}/kernel/reset", params={"scope": session_id})
            resp.raise_for_status()
        return True
    except Exception:
        return False


def copy_workspace_into_project(*, owner: str | None, session_id: str, project_id: str) -> bool:
    """Copy a chat's private workspace into its project's. Files already there stay,
    and the private copy remains, so a chat moved out again finds its files. Never
    raises: False means it is still to do."""
    from src.projects import WORKSPACE_CHAT_ID, workspace_ref

    if not sandbox_enabled():
        return True
    account = safe_user_id(owner)
    source_path = f"/users/{quote(account, safe='')}/workspaces/{quote(session_id, safe='')}"
    try:
        if MANAGER_URL:
            # Two sandboxes: the chat's files travel as a zip through the app,
            # and what the project already has stays (keep_existing).
            import base64

            src_base, src_headers = sandbox_for(account)
            with httpx.Client(
                headers=src_headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=10.0)
            ) as client:
                resp = client.get(f"{src_base}{source_path}/files/zip")
                resp.raise_for_status()
                archive = resp.content
            target, target_headers = _workspace_sync(None, workspace_ref(project_id))
            with httpx.Client(
                headers=target_headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=10.0)
            ) as client:
                resp = client.post(
                    f"{target}/files/unpack",
                    json={
                        "path": ".",
                        "zip_b64": base64.b64encode(archive).decode("ascii"),
                        "keep_existing": True,
                    },
                )
                resp.raise_for_status()
                if resp.json().get("exit_code", 0) != 0:
                    return False
            return True
        with httpx.Client(
            headers=_SANDBOX_HEADERS, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=10.0)
        ) as client:
            resp = client.post(
                f"{SANDBOX_URL}{source_path}/copy-into",
                json={
                    "target_user_id": workspace_ref(project_id),
                    "target_chat_id": WORKSPACE_CHAT_ID,
                },
            )
            resp.raise_for_status()
        return True
    except Exception:
        return False


async def delete_workspace(*, owner: str | None, session_id: str | None) -> bool:
    """Delete a chat's sandbox workspace (files + dir). Best-effort: never raise,
    so a down/disabled sandbox can't block chat deletion. Returns True on success."""
    if not session_id or not sandbox_enabled() or _shared_with_project(session_id):
        return False
    try:
        url, headers = await _workspace(owner, session_id)
        async with httpx.AsyncClient(
            headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)
        ) as client:
            resp = await client.delete(
                f"{url}",
            )
            resp.raise_for_status()
        return True
    except Exception:
        return False


def delete_workspace_sync(owner: str | None, session_id: str | None) -> bool:
    """Sync wrapper for delete_workspace, for use from non-async delete routes."""
    if not session_id or not sandbox_enabled() or _shared_with_project(session_id):
        return False
    try:
        url, headers = _workspace_sync(owner, session_id)
        with httpx.Client(headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            resp = client.delete(url)
            resp.raise_for_status()
        return True
    except Exception:
        return False


async def fork_workspace(*, owner: str | None, session_id: str, target_session_id: str) -> bool:
    """Give a forked chat the source chat's workspace, as hard links rather than
    copies. Never raises: a fork without its files beats no fork, and False lets
    the caller say so. True also when there is no sandbox and so nothing to carry."""
    if not sandbox_enabled():
        return True
    # A fork stays in the project, and so in the workspace it already shares.
    if _shared_with_project(session_id):
        return True
    try:
        url, headers = await _workspace(owner, session_id)
        async with httpx.AsyncClient(
            headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=10.0)
        ) as client:
            resp = await client.post(
                f"{url}/fork",
                json={"target_chat_id": target_session_id},
            )
            resp.raise_for_status()
        return True
    except Exception:
        return False


async def list_artifacts(*, owner: str | None, session_id: str | None) -> list[dict[str, Any]]:
    """List files in a chat's sandbox workspace (uploads + generated results)."""
    if not session_id:
        return []
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=15.0)
    ) as client:
        resp = await client.get(
            f"{url}/artifacts",
        )
        resp.raise_for_status()
        return resp.json().get("artifacts", [])


async def list_workspace(*, owner: str | None, session_id: str) -> dict[str, Any]:
    """A workspace's files and folders. `dirs` is what keeps an empty folder on
    screen; an older sandbox doesn't send it, and folders then come from the paths."""
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=15.0)
    ) as client:
        resp = await client.get(f"{url}/artifacts")
        resp.raise_for_status()
        data = resp.json()
    return {"artifacts": data.get("artifacts", []), "dirs": data.get("dirs", [])}


async def list_artifacts_bulk(
    *, owner: str | None, session_ids: list[str]
) -> dict[str, list[dict[str, Any]]]:
    """Workspace files for many chats in one call, keyed by session id. Chats
    without a workspace are absent. Raises on an older sandbox without the
    route (404), so callers can fall back to leaving workspace files out."""
    if not session_ids:
        return {}
    account = safe_user_id(owner)
    base, headers = await sandbox_for_async(account)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(SANDBOX_TIMEOUT, connect=15.0)
    ) as client:
        resp = await client.post(
            f"{base}/users/{quote(account, safe='')}/artifacts",
            json={"chat_ids": session_ids},
        )
        resp.raise_for_status()
        return resp.json().get("workspaces", {})


async def move_artifact(*, owner: str | None, session_id: str | None, src: str, dst: str) -> bool:
    """Rename/move a file inside a chat's workspace. Returns True on success."""
    if not session_id:
        return False
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)
    ) as client:
        resp = await client.post(
            f"{url}/files/move",
            json={"src": src, "dst": dst},
        )
        resp.raise_for_status()
        data = resp.json()
    return data.get("exit_code", 1) == 0


async def delete_artifact(*, owner: str | None, session_id: str | None, path: str) -> bool:
    """Delete a file or directory in a chat's workspace. Returns True on success."""
    if not session_id:
        return False
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(30.0, connect=10.0)
    ) as client:
        resp = await client.post(
            f"{url}/files/delete",
            json={"path": path},
        )
        resp.raise_for_status()
        data = resp.json()
    return data.get("exit_code", 1) == 0


async def download_workspace_zip(*, owner: str | None, session_id: str | None) -> bytes:
    """Fetch the whole workspace as a zip archive."""
    if not session_id:
        raise RuntimeError("zip requires a session_id")
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(None, connect=15.0)
    ) as client:
        resp = await client.get(
            f"{url}/files/zip",
        )
        resp.raise_for_status()
        return resp.content


async def download_artifact(
    *, owner: str | None, session_id: str | None, path: str
) -> tuple[bytes, str, str]:
    """Fetch a workspace file's raw bytes. Returns (content, content_type, filename)."""
    if not session_id:
        raise RuntimeError("sandbox download requires a session_id")
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(None, connect=15.0)
    ) as client:
        resp = await client.get(
            f"{url}/files/download",
            params={"path": path},
        )
        resp.raise_for_status()
        ctype = resp.headers.get("content-type", "application/octet-stream")
        fname = Path(path).name
        return resp.content, ctype, fname


async def preview_office_artifact(*, owner: str | None, session_id: str | None, path: str) -> bytes:
    """Render a workspace Word document to PDF in the sandbox."""
    if not session_id:
        raise RuntimeError("office preview requires a session_id")
    url, headers = await _workspace(owner, session_id)
    async with httpx.AsyncClient(
        headers=headers, timeout=httpx.Timeout(120.0, connect=15.0)
    ) as client:
        resp = await client.get(
            f"{url}/files/office-preview",
            params={"path": path},
        )
        resp.raise_for_status()
        return resp.content
