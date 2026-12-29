"""Agent plugins (src/agent_plugins.py), for the primary admin only: a plugin is
foreign code that keeps running on this machine, and its tools hand out access."""

import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from routes.device_routes import admin
from src import agent_plugins as plugins

log = logging.getLogger(__name__)


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"  # an invitation is not for a cache


# The page comes from a foreign container. ``sandbox`` gives it an origin of its
# own even when opened outside the frame: no cookies, no Talos API, no network.
# All it can do is ask the page around it to run this plugin's tools.
PAGE_CSP = (
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; "
    "frame-ancestors 'self'"
)

router = APIRouter(
    prefix="/api/admin/plugins", tags=["plugins"], dependencies=[Depends(admin), Depends(_no_store)]
)


class Repository(BaseModel):
    url: str
    branch: str = ""


class Install(Repository):
    name: str


class Settings(BaseModel):
    env: Dict[str, Optional[str]] = {}
    endpoint: Optional[str] = None
    speech: Optional[bool] = None


class Call(BaseModel):
    arguments: Dict[str, Any] = {}


def _do(work, *args):
    try:
        return work(*args)
    except plugins.PluginError as e:
        raise HTTPException(409, str(e)) from e


def _change(user: str, what: str, name: str, work, *args) -> Dict[str, Any]:
    log.info("plugin %s: %s by %s", name, what, user)
    _do(work, *args)
    return plugins.overview()


# Plain functions, so FastAPI runs them in its thread pool: they wait for Git,
# image downloads and the plugin.


@router.get("")
def overview():
    return plugins.overview()


@router.post("/look")
def look(body: Repository):
    """What a repository offers; installs nothing."""
    found = _do(plugins.fetch, body.url, body.branch)
    keys = ("name", "title", "version", "description", "problem")
    return {
        **{k: found[k] for k in ("url", "branch", "commit")},
        "plugins": [
            {
                **{k: p.get(k, "") for k in keys},
                "image": (p.get("server") or {}).get("image", ""),
            }
            for p in found["plugins"]
        ],
    }


@router.post("")
def install(body: Install, user: str = Depends(admin)):
    return _change(user, "install", body.name, plugins.install, body.url, body.branch, body.name)


@router.patch("/{name}")
def configure(name: str, body: Settings, user: str = Depends(admin)):
    settings = (body.env, body.endpoint, body.speech)
    return _change(user, "configure", name, plugins.configure, name, *settings)


@router.post("/{name}/update")
def update(name: str, user: str = Depends(admin)):
    return _change(user, "update", name, plugins.update, name)


@router.post("/{name}/start")
def start(name: str, user: str = Depends(admin)):
    return _change(user, "start", name, plugins.start, name)


@router.post("/{name}/stop")
def stop(name: str, user: str = Depends(admin)):
    return _change(user, "stop", name, plugins.stop, name)


@router.delete("/{name}")
def remove(name: str, user: str = Depends(admin)):
    return _change(user, "remove", name, plugins.remove, name)


@router.get("/{name}/newer")
def newer(name: str):
    return _do(plugins.newer, name)


@router.get("/{name}/page")
def page(name: str):
    html = _do(plugins.page, name)
    return HTMLResponse(
        html, headers={"Content-Security-Policy": PAGE_CSP, "Cache-Control": "no-store"}
    )


@router.get("/{name}/tools")
def tools(name: str):
    return _do(plugins.tools, name)


@router.post("/{name}/tools/{tool}")
def call(name: str, tool: str, body: Call, user: str = Depends(admin)):
    log.info("plugin %s: tool %s by %s", name, tool, user)
    return _do(plugins.call, name, tool, body.arguments)
