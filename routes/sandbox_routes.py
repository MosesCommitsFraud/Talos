import os
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request

from core.middleware import require_admin

SANDBOX_URL = os.getenv("TALOS_SANDBOX_URL", "http://talos-sandbox:7800").rstrip("/")
_SANDBOX_KEY = os.getenv("TALOS_SANDBOX_KEY", "").strip()
_SANDBOX_HEADERS = {"X-Talos-Sandbox-Key": _SANDBOX_KEY} if _SANDBOX_KEY else {}


def setup_sandbox_routes() -> APIRouter:
    router = APIRouter(prefix="/api/sandbox", tags=["sandbox"])

    async def call(method: str, path: str) -> dict[str, Any]:
        try:
            async with httpx.AsyncClient(headers=_SANDBOX_HEADERS, timeout=15.0) as client:
                response = await client.request(method, f"{SANDBOX_URL}{path}")
            response.raise_for_status()
            data = response.json()
            return data if isinstance(data, dict) else {"data": data}
        except httpx.HTTPError as exc:
            raise HTTPException(502, f"Sandbox unavailable: {exc}") from exc

    @router.get("/health")
    async def health(request: Request):
        require_admin(request)
        from src.sandbox_client import MANAGER_URL, manager_call

        if MANAGER_URL:
            import asyncio

            try:
                listing = await asyncio.to_thread(manager_call, "GET", "/sandboxes")
            except httpx.HTTPError as exc:
                raise HTTPException(502, f"Sandbox manager unavailable: {exc}") from exc
            return {"ok": True, "mode": "per-account", **listing}
        return await call("GET", "/health")

    @router.post("/users/{user_id}/ensure")
    async def ensure_user(request: Request, user_id: str):
        require_admin(request)
        from src.sandbox_client import MANAGER_URL, sandbox_for_async

        if MANAGER_URL:
            base, headers = await sandbox_for_async(user_id)
            async with httpx.AsyncClient(headers=headers, timeout=30.0) as client:
                response = await client.post(f"{base}/users/{user_id}/ensure")
            response.raise_for_status()
            return response.json()
        return await call("POST", f"/users/{user_id}/ensure")

    return router
