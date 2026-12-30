"""agent_plugins.py

Installs agent plugins (https://agent-plugins.org, format 1.1) from a Git
repository and keeps their settings.

What is used of a plugin is its MCP server, if that is started with
``docker run``: such a server is a service of its own that runs all the time in
its own container (sandbox/plugin_runner.py holds the Docker socket and starts
it). The ``docker run`` line is read, not executed. A line that asks for more
than an image, arguments, variables and named volumes is refused here.

A plugin's tools are for its operator, on the admin page. They are not offered
to the chat: one of them may hand out access, as an invitation does.

Repository layout: ``.agents/plugins/marketplace.json`` lists the plugins and
their folders; without it, the repository itself is the plugin.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import httpx

from src import rag_git_sync as gs
from src.secret_storage import decrypt, encrypt

logger = logging.getLogger(__name__)

RUNNER_URL = os.getenv("TALOS_PLUGIN_RUNNER_URL", "").strip().rstrip("/")
_RUNNER_KEY = os.getenv("TALOS_PLUGIN_RUNNER_KEY", "").strip()
CATALOG = ".agents/plugins/marketplace.json"
FILENAME = "agent_plugins.json"
# Fetching an image on a slow line takes minutes.
APPLY_TIMEOUT = 960.0
CALL_TIMEOUT = 140.0
# The one kind of page MCP Apps defines.
PAGE_TYPE = "text/html;profile=mcp-app"
MAX_FILE = 256 * 1024

_NAME = re.compile(r"[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?")
_VARIABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
_SECRET = re.compile(r"KEY|TOKEN|SECRET|PASSWORD", re.IGNORECASE)
# The names under which a plugin asks for an OpenAI-compatible server. If it has
# them, the admin can pick one of Talos' model servers instead of typing.
AI_URL, AI_KEY = "AI_BASE_URL", "AI_API_KEY"
# The same for speech. Talos has one speech server, so a plugin that wants one
# gets it without asking; the admin can switch that off.
SPEECH_URL, SPEECH_MODEL = "DICTATION_BASE_URL", "DICTATION_MODEL"

_lock = threading.RLock()


class PluginError(Exception):
    """The message is meant for the admin."""


# ---------------------------------------------------------------------------
# Reading a repository
# ---------------------------------------------------------------------------


def _json_file(path: Path) -> Dict[str, Any]:
    if path.stat().st_size > MAX_FILE:
        raise PluginError(f"{path.name} is too large")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError) as e:
        raise PluginError(f"{path.name} can't be read: {e}")
    if not isinstance(data, dict):
        raise PluginError(f"{path.name} is not a JSON object")
    return data


def parse_docker_run(args: List[str], env: Dict[str, str]) -> Dict[str, Any]:
    """``docker run`` arguments as image, args, volumes and variables.

    ``variables`` maps each name to its preset ("" = to be entered). ``env`` are
    the variables of the docker command itself, which ``-e NAME`` passes on.
    """
    if not args or args[0] != "run":
        raise PluginError("The MCP server has to be started with `docker run`")
    out: Dict[str, Any] = {"image": "", "args": [], "volumes": [], "variables": {}}
    rest = list(args[1:])
    while rest:
        arg = rest.pop(0)
        if not arg.startswith("-"):
            out["image"], out["args"] = arg, rest
            break
        if arg in ("-i", "--interactive", "--rm", "--init"):
            continue
        flag, given, value = arg.partition("=")
        if flag not in ("-e", "--env", "-v", "--volume"):
            raise PluginError(f"`docker run {arg}` is not supported")
        if not given:
            if not rest:
                raise PluginError(f"`docker run {arg}` lacks its value")
            value = rest.pop(0)
        if flag in ("-e", "--env"):
            name, preset, text = value.partition("=")
            if not _VARIABLE.fullmatch(name):
                raise PluginError(f"Not a variable: {name}")
            out["variables"][name] = text if preset else str(env.get(name, ""))
            continue
        parts = value.split(":")
        read_only = parts[2:] == ["ro"]
        if len(parts) not in (2, 3) or (len(parts) == 3 and parts[2] not in ("ro", "rw")):
            raise PluginError(f"Not a volume: {value}")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", parts[0]):
            raise PluginError(f"Folders of this machine can't be used by a plugin: {parts[0]}")
        out["volumes"].append({"name": parts[0], "path": parts[1], "read_only": read_only})
    if not out["image"]:
        raise PluginError("`docker run` names no image")
    texts = [out["image"], *out["args"], *out["variables"].values()]
    if any("${" in t for t in texts):
        raise PluginError("Files of the plugin (${PLUGIN_ROOT}) can't be used in a container")
    return out


def read_plugin(folder: Path) -> Dict[str, Any]:
    """Manifest and server of the plugin in ``folder``."""
    if not (folder / "plugin.json").is_file():
        raise PluginError("There is no plugin.json")
    manifest = _json_file(folder / "plugin.json")
    name = manifest.get("name")
    if not isinstance(name, str) or not _NAME.fullmatch(name) or "--" in name or ".." in name:
        raise PluginError("plugin.json has no valid name")
    if not (folder / "mcp.json").is_file():
        raise PluginError("The plugin has no MCP server (mcp.json)")
    servers = _json_file(folder / "mcp.json").get("mcpServers")
    if not isinstance(servers, dict) or len(servers) != 1:
        raise PluginError("The plugin has to have exactly one MCP server")
    server = next(iter(servers.values()))
    if (
        not isinstance(server, dict)
        or server.get("type") != "stdio"
        or server.get("command") != "docker"
    ):
        raise PluginError("Only MCP servers that are started with `docker run` are supported")
    args = server.get("args") or []
    env = server.get("env") or {}
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise PluginError("The arguments in mcp.json have to be texts")
    if not isinstance(env, dict):
        raise PluginError("`env` in mcp.json has to be an object")
    return {
        "name": name,
        "title": str(manifest.get("displayName") or name)[:120],
        "version": str(manifest.get("version") or "")[:60],
        "description": str(manifest.get("description") or "")[:500],
        "server": parse_docker_run(args, env),
    }


def _folders(checkout: Path) -> List[Tuple[str, Path]]:
    if not (checkout / CATALOG).is_file():
        return [(checkout.name, checkout)]
    listed = _json_file(checkout / CATALOG).get("plugins")
    out = []
    for item in listed if isinstance(listed, list) else []:
        source = item.get("source") if isinstance(item, dict) else None
        path = source.get("path") if isinstance(source, dict) else source
        if not isinstance(path, str):
            continue
        folder = (checkout / path).resolve()
        if not folder.is_relative_to(checkout.resolve()):
            continue
        out.append((str(item.get("name") or path), folder))
    return out


def read_repository(checkout: Path) -> List[Dict[str, Any]]:
    """Every plugin of a checkout; one that can't be used carries a ``problem``."""
    out = []
    for name, folder in _folders(checkout):
        try:
            out.append(read_plugin(folder))
        except PluginError as e:
            out.append({"name": name, "title": name, "problem": str(e)})
    return out


def fetch(url: str, branch: str = "") -> Dict[str, Any]:
    """The plugins at the tip of ``branch`` (also a tag or commit; "" = default)."""
    try:
        repo = gs.normalize_repos([{"url": url, "branch": branch}])[0]
    except ValueError as e:
        raise PluginError(str(e))
    with tempfile.TemporaryDirectory(prefix="talos-plugin-", ignore_cleanup_errors=True) as tmp:
        checkout = Path(tmp) / "repository"
        checkout.mkdir()
        ref = repo["branch"] or "HEAD"
        try:
            gs._git(["init", "--quiet"], checkout, "")
            gs._git(
                ["fetch", "--quiet", "--depth", "1", "--no-tags", repo["url"], ref], checkout, ""
            )
            commit = gs._git(["rev-parse", "FETCH_HEAD"], checkout, "")
            gs._git(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"], checkout, "")
        except gs.GitSyncError as e:
            raise PluginError(str(e))
        plugins = read_repository(checkout)
    return {"url": repo["url"], "branch": repo["branch"], "commit": commit, "plugins": plugins}


# ---------------------------------------------------------------------------
# What is installed
# ---------------------------------------------------------------------------


def _path() -> Path:
    from src.constants import DATA_DIR

    return Path(DATA_DIR) / FILENAME


def load() -> Dict[str, Dict[str, Any]]:
    try:
        text = _path().read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    # A damaged file is an error, not an empty list: the next save would lose it all.
    return json.loads(text)


def _save(plugins: Dict[str, Dict[str, Any]]) -> None:
    from core.atomic_io import atomic_write_json

    atomic_write_json(str(_path()), plugins, indent=2)


def _get(name: str) -> Dict[str, Any]:
    plugin = load().get(name)
    if plugin is None:
        raise PluginError(f"There is no plugin {name}")
    return plugin


def model_servers() -> List[Dict[str, str]]:
    from core.database import ModelEndpoint, SessionLocal

    db = SessionLocal()
    try:
        rows = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True).all()  # noqa: E712
        return [
            {"id": r.id, "name": r.name, "url": r.base_url, "key": r.api_key or ""}
            for r in rows
            if (r.model_type or "llm") == "llm"
        ]
    finally:
        db.close()


def speech_server() -> Dict[str, str]:
    """Talos' own speech server (src/speech_model.py) as base address and
    model, {} without one. Only the OpenAI kind: services/video_asr answers in a
    form of its own, which no plugin knows. The model is only a name set by hand;
    otherwise the plugin asks the server, and so notices when it changes."""
    from src import speech_model as speech
    from src.rag_config import global_config

    url, model = speech.speech_server(global_config())
    base = speech.base_url(url)
    if not base:
        return {}
    return {"url": base, "model": model}


def _uses_speech(plugin: Dict[str, Any]) -> bool:
    return SPEECH_URL in plugin["server"]["variables"] and plugin.get("speech", True)


def environment(plugin: Dict[str, Any]) -> Dict[str, str]:
    """The variables a plugin's container gets: presets, then the chosen model
    server and Talos' speech model, then what the admin entered. Empty ones are
    left out."""
    variables = plugin["server"]["variables"]
    env = dict(variables)
    # An address of its own is another server: Talos' model name does not fit it.
    if _uses_speech(plugin) and SPEECH_URL not in plugin.get("env", {}):
        speech = speech_server()
        if speech:
            env.update({SPEECH_URL: speech["url"], SPEECH_MODEL: speech["model"]})
    if plugin.get("endpoint"):
        chosen = next((m for m in model_servers() if m["id"] == plugin["endpoint"]), None)
        if chosen is None:
            raise PluginError("The chosen model server no longer exists. Choose another one.")
        env.update({AI_URL: chosen["url"], AI_KEY: chosen["key"]})
    env.update({k: decrypt(v) for k, v in plugin.get("env", {}).items()})
    return {k: v for k, v in env.items() if k in variables and v}


def _public(plugin: Dict[str, Any]) -> Dict[str, Any]:
    """A plugin as the browser sees it: secrets only as "is set"."""
    env = plugin.get("env", {})
    variables = []
    for name, preset in plugin["server"]["variables"].items():
        secret = bool(_SECRET.search(name))
        value = decrypt(env[name]) if name in env else ""
        variables.append(
            {
                "name": name,
                "secret": secret,
                "set": bool(value),
                "value": "" if secret else value,
                "preset": "" if secret else preset,
            }
        )
    keys = ("name", "title", "version", "description", "url", "branch", "commit")
    return {
        **{k: plugin.get(k, "") for k in keys},
        "image": plugin["server"]["image"],
        "endpoint": plugin.get("endpoint", ""),
        "takes_model_server": AI_URL in plugin["server"]["variables"],
        "takes_speech": SPEECH_URL in plugin["server"]["variables"],
        "speech": _uses_speech(plugin),
        "variables": variables,
    }


# ---------------------------------------------------------------------------
# The runner
# ---------------------------------------------------------------------------


def _runner(method: str, path: str, body: Any = None, timeout: float = 90.0) -> Any:
    if not RUNNER_URL:
        raise PluginError("The plugin runner is not set up (docker-compose.plugins.yml)")
    try:
        resp = httpx.request(
            method,
            f"{RUNNER_URL}{path}",
            json=body,
            headers={"X-Talos-Plugin-Runner-Key": _RUNNER_KEY},
            timeout=httpx.Timeout(timeout, connect=5.0),
        )
    except httpx.HTTPError as e:
        raise PluginError(f"The plugin runner did not answer: {type(e).__name__}")
    try:
        data = resp.json()
    except ValueError:
        data = {}
    if resp.status_code >= 400:
        detail = data.get("detail") if isinstance(data, dict) else None
        raise PluginError(
            detail if isinstance(detail, str) else f"Plugin runner: HTTP {resp.status_code}"
        )
    return data


def _at(name: str) -> str:
    if not _NAME.fullmatch(name):
        raise PluginError(f"Not a plugin name: {name}")
    return f"/plugins/{quote(name, safe='')}"


def _apply(plugin: Dict[str, Any]) -> None:
    server = plugin["server"]
    spec = {k: server[k] for k in ("image", "args", "volumes")}
    _runner("PUT", _at(plugin["name"]), {**spec, "env": environment(plugin)}, timeout=APPLY_TIMEOUT)


def overview() -> Dict[str, Any]:
    problem, states = "", {}
    if RUNNER_URL:
        try:
            states = {p["name"]: p for p in _runner("GET", "/plugins")["plugins"]}
        except PluginError as e:
            problem = str(e)
    plugins = []
    for name, plugin in sorted(load().items()):
        state = states.get(name) or {}
        plugins.append(
            {
                **_public(plugin),
                "state": state.get("state", "unknown" if problem else "missing"),
                "log": state.get("log", ""),
            }
        )
    return {
        "available": bool(RUNNER_URL),
        "problem": problem,
        "plugins": plugins,
        "model_servers": [{"id": m["id"], "name": m["name"]} for m in model_servers()],
        "speech_server": bool(speech_server()),
    }


def install(url: str, branch: str, name: str) -> None:
    """Install a plugin or bring it to the current state of its repository. The
    settings stay. Saved before it starts, so a start that fails (a missing
    variable, an image not published yet) can be repeated from the page."""
    found = fetch(url, branch)
    plugin = next((p for p in found["plugins"] if p["name"] == name), None)
    if plugin is None:
        raise PluginError(f"There is no plugin {name} in this repository")
    if plugin.get("problem"):
        raise PluginError(plugin["problem"])
    with _lock:
        plugins = load()
        old = plugins.get(name)
        if old and old["url"] != found["url"]:
            # Otherwise another repository would take over the data under this name.
            raise PluginError(f"{name} is already installed from {old['url']}. Remove it first.")
        plugin.update({k: found[k] for k in ("url", "branch", "commit")})
        plugin["env"] = (old or {}).get("env", {})
        plugin["endpoint"] = (old or {}).get("endpoint", "")
        plugin["speech"] = (old or {}).get("speech", True)
        plugins[name] = plugin
        _save(plugins)
    _apply(plugin)


def newer(name: str) -> Dict[str, str]:
    """What an update would bring: the version in the repository, "" if it is
    the installed one."""
    plugin = _get(name)
    found = fetch(plugin["url"], plugin["branch"])
    there = next((p for p in found["plugins"] if p["name"] == name), None)
    if there is None:
        raise PluginError(f"There is no plugin {name} in this repository any more")
    if there.get("problem"):
        raise PluginError(there["problem"])
    same = (there["version"], there["server"]["image"]) == (
        plugin["version"],
        plugin["server"]["image"],
    )
    return {"version": "" if same else there["version"]}


def update(name: str) -> None:
    plugin = _get(name)
    install(plugin["url"], plugin["branch"], name)


def configure(
    name: str,
    env: Dict[str, Optional[str]],
    endpoint: Optional[str],
    speech: Optional[bool] = None,
) -> None:
    """Set variables (None or "" = back to the preset) and restart with them."""
    with _lock:
        plugins = load()
        plugin = plugins.get(name)
        if plugin is None:
            raise PluginError(f"There is no plugin {name}")
        for key, value in env.items():
            if key not in plugin["server"]["variables"]:
                raise PluginError(f"The plugin has no variable {key}")
            if value:
                plugin["env"][key] = encrypt(value.strip())
            else:
                plugin["env"].pop(key, None)
        if endpoint is not None:
            if endpoint and AI_URL not in plugin["server"]["variables"]:
                raise PluginError("This plugin does not use a model server")
            plugin["endpoint"] = endpoint
        if speech is not None:
            plugin["speech"] = speech
        environment(plugin)  # names a model server that is gone before anything is saved
        _save(plugins)
    _apply(plugin)


def start(name: str) -> None:
    # Created anew rather than started: the model server may have changed since.
    _apply(_get(name))


def restart_all(wait: float = 60.0) -> None:
    """Restart the plugins with Talos, so that an update or a changed server
    reaches them. One the admin stopped stays stopped."""
    if not RUNNER_URL or not load():
        return
    deadline = time.monotonic() + wait
    while True:  # the runner may start later than Talos
        try:
            states = {p["name"]: p["state"] for p in _runner("GET", "/plugins")["plugins"]}
            break
        except PluginError as e:
            if time.monotonic() > deadline:
                logger.warning("plugins not restarted: %s", e)
                return
            time.sleep(2)
    for name, plugin in load().items():
        # Stopping leaves the container; a missing one was lost.
        if states.get(name, "missing") not in ("running", "restarting", "missing"):
            continue
        try:
            _apply(plugin)
            logger.info("plugin %s restarted", name)
        except PluginError as e:
            logger.warning("plugin %s not restarted: %s", name, e)


def stop(name: str) -> None:
    _get(name)
    _runner("POST", f"{_at(name)}/stop")


def remove(name: str) -> None:
    """Take the plugin away. Its volumes stay: installed again, it has its data."""
    _get(name)
    _runner("DELETE", _at(name))
    with _lock:
        plugins = load()
        plugins.pop(name, None)
        _save(plugins)


def _ask(name: str, method: str, params: Dict[str, Any]) -> Dict[str, Any]:
    _get(name)
    body = {"method": method, "params": params}
    result = _runner("POST", f"{_at(name)}/rpc", body, timeout=CALL_TIMEOUT)["result"]
    return result if isinstance(result, dict) else {}


def _listed(name: str) -> List[Dict[str, Any]]:
    listed = _ask(name, "tools/list", {}).get("tools")
    return [
        t
        for t in (listed if isinstance(listed, list) else [])
        if isinstance(t, dict) and isinstance(t.get("name"), str)
    ]


def _page_uri(tool: Dict[str, Any]) -> str:
    """The page that belongs to a tool (MCP Apps), or ""."""
    meta = tool.get("_meta")
    ui = meta.get("ui") if isinstance(meta, dict) else None
    uri = ui.get("resourceUri") if isinstance(ui, dict) else None
    return uri if isinstance(uri, str) and uri.startswith("ui://") else ""


def page(name: str) -> str:
    """The page a plugin brings for its operator. Foreign HTML: only ever served
    into a sandboxed frame, see routes/plugin_routes.py."""
    uri = next((u for u in map(_page_uri, _listed(name)) if u), "")
    if not uri:
        raise PluginError("This plugin has no page")
    contents = _ask(name, "resources/read", {"uri": uri}).get("contents")
    first = contents[0] if isinstance(contents, list) and contents else None
    first = first if isinstance(first, dict) else {}
    html = first.get("text")
    if first.get("mimeType") != PAGE_TYPE or not isinstance(html, str):
        raise PluginError("The page of this plugin can not be shown")
    return html


def tools(name: str) -> List[Dict[str, Any]]:
    out = []
    for tool in _listed(name):
        schema = tool.get("inputSchema")
        hints = tool.get("annotations")
        hints = hints if isinstance(hints, dict) else {}
        props = schema.get("properties") if isinstance(schema, dict) else None
        out.append(
            {
                "name": tool["name"],
                "title": str(tool.get("title") or ""),
                "description": str(tool.get("description") or ""),
                "read_only": hints.get("readOnlyHint") is True,
                "destructive": hints.get("destructiveHint") is True,
                "page": bool(_page_uri(tool)),
                "inputs": [
                    {
                        "name": key,
                        "description": str(
                            (p if isinstance(p, dict) else {}).get("description") or ""
                        ),
                        "required": key in (schema.get("required") or []),
                    }
                    for key, p in (props if isinstance(props, dict) else {}).items()
                ],
            }
        )
    return out


def call(name: str, tool: str, arguments: Dict[str, Any]) -> Dict[str, Any]:
    """Run one tool; text and images of its answer, and its data for the page."""
    result = _ask(name, "tools/call", {"name": tool, "arguments": arguments})
    content = []
    for part in result.get("content") or []:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text":
            content.append({"type": "text", "text": str(part.get("text") or "")})
        elif part.get("type") == "image" and part.get("mimeType") in ("image/png", "image/jpeg"):
            content.append(
                {"type": "image", "mime": part["mimeType"], "data": str(part.get("data") or "")}
            )
    data = result.get("structuredContent")
    return {
        "content": content,
        "data": data if isinstance(data, dict) else None,
        "error": bool(result.get("isError")),
    }
