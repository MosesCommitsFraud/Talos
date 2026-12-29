"""Agent plugins (src/agent_plugins.py), for the primary admin only: a plugin is
foreign code that keeps running on this machine, and its tools hand out access."""

import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from routes.device_routes import admin
from src import agent_plugins as plugins

log = logging.getLogger(__name__)


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"  # an invitation is not for a cache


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
    return _change(user, "configure", name, plugins.configure, name, body.env, body.endpoint)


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


@router.get("/{name}/tools")
def tools(name: str):
    return _do(plugins.tools, name)


@router.post("/{name}/tools/{tool}")
def call(name: str, tool: str, body: Call, user: str = Depends(admin)):
    log.info("plugin %s: tool %s by %s", name, tool, user)
    return _do(plugins.call, name, tool, body.arguments)
