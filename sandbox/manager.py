"""Talos sandbox manager: one sandbox container per sandbox account.

The code sandbox (sandboxd.py) separates accounts by Linux user inside one
shared container. That is not enough once Talos runs for customers: code from
one account must not even see the processes, /tmp or resource use of another.
This service gives every sandbox account (a user, a project, an external MCP
session) a container of its own, started from the same image and running the
same daemon, so nothing in sandboxd changes.

Why a separate service: creating containers needs the Docker socket, and
whoever holds it controls the host. The app is reachable from outside and must
not hold it. This service holds it, does one fixed thing with it (start the
sandbox image with fixed limits for an account), is reachable only from the
app over its own internal network, and requires a key.

API (header ``X-Talos-Sandbox-Manager-Key``):

* ``POST /sandboxes/{account}``: make sure the account's container runs;
  returns ``{"url", "key"}`` the app talks to its daemon with.
* ``DELETE /sandboxes/{account}?volumes=true``: remove it (and its files).
* ``POST /sandboxes/cleanup`` ``{"prefix", "keep"}``: remove the containers of
  accounts starting with ``prefix`` except those in ``keep`` (MCP sessions
  after an app restart).
* ``GET /sandboxes``: what runs, for monitoring.
* ``GET /info``: the sandbox network's subnet, which the app refuses requests from.
* ``GET /health``: no key needed.

Configuration (environment):

* ``TALOS_SANDBOX_MANAGER_KEY`` (required): shared with the app. Each sandbox
  daemon gets its own key derived from it, so one sandbox cannot call another.
* ``TALOS_SANDBOX_IMAGE``: image of the sandboxes; default this container's own.
* ``TALOS_SANDBOX_NETWORK_MODE``: ``per-sandbox`` (default) gives every
  sandbox an internal network of its own that only it and the app are on, so
  no sandbox can reach another at all; ``shared`` puts them all on one network.
* ``TALOS_SANDBOX_SUBNET_POOL`` (``10.213.0.0/16``): the address range the
  per-sandbox networks are cut from (a /28 each). Pick one that is not used in
  the host's LAN or VPN.
* ``TALOS_SANDBOX_APP_SERVICE`` (``talos-app``): compose service of the app,
  which is connected to every sandbox network.
* ``TALOS_SANDBOX_NETWORK``: the shared network (``shared`` mode); default
  ``<compose project>_sandbox-net``.
* ``TALOS_SANDBOX_PREFIX``: container/volume name prefix; default ``<project>-sbx``.
* ``TALOS_SANDBOX_MEM`` (2g), ``TALOS_SANDBOX_CPUS`` (2), ``TALOS_SANDBOX_PIDS`` (512):
  limits per sandbox.
* ``TALOS_SANDBOX_MAX`` (50): most sandboxes running at once.
* ``TALOS_SANDBOX_IDLE_MINUTES`` (0 = never): stop a sandbox nobody used for
  that long (at least 5). Its files stay; the next use starts it again.
  Stopping ends running background jobs, which is why it is off by default.
* ``TALOS_SANDBOX_RUNTIME``: e.g. ``runsc`` for gVisor, when installed on the host.
* ``TALOS_SANDBOX_APT_PACKAGES`` / ``_PIP_PACKAGES`` / ``_NPM_PACKAGES``:
  passed on to every sandbox.

A new sandbox image reaches the accounts like this: when this service starts
(it is recreated with the image on an update), it removes every sandbox whose
container runs an older image; a stopped one found on use is replaced too. The
volumes stay, so the next use starts the new image with the account's files.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import socket
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote

import httpx
from fastapi import Body, FastAPI, HTTPException, Request

logger = logging.getLogger("talos.sandbox.manager")
logging.basicConfig(level=logging.INFO)

DOCKER_SOCKET = os.getenv("TALOS_DOCKER_SOCKET", "/var/run/docker.sock")
MANAGER_KEY = os.getenv("TALOS_SANDBOX_MANAGER_KEY", "").strip()
DAEMON_PORT = 7800
HOME_ROOT = "/home/talos"
STATE_DIR = "/var/lib/talos-sandbox"
LABEL_MANAGER = "talos.sandbox.manager"
LABEL_ACCOUNT = "talos.sandbox.account"
# Capabilities the daemon does not need: it creates accounts, changes owners
# and drops to the account with gosu (CHOWN, DAC_OVERRIDE, FOWNER, SETUID,
# SETGID, KILL stay), nothing more.
CAP_DROP = ["NET_RAW", "MKNOD", "AUDIT_WRITE", "SETFCAP", "SYS_CHROOT", "NET_BIND_SERVICE"]
_PASS_THROUGH_ENV = (
    "TALOS_SANDBOX_APT_PACKAGES",
    "TALOS_SANDBOX_PIP_PACKAGES",
    "TALOS_SANDBOX_NPM_PACKAGES",
)
_START_WAIT_SECONDS = float(os.getenv("TALOS_SANDBOX_START_WAIT", "180"))

app = FastAPI(title="Talos Sandbox Manager", version="0.1.0")

_locks: Dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()
_last_used: Dict[str, float] = {}
_settings: Dict[str, Any] = {}
_subnet_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Docker Engine API over the socket
# ---------------------------------------------------------------------------


def _docker() -> httpx.Client:
    return httpx.Client(
        transport=httpx.HTTPTransport(uds=DOCKER_SOCKET),
        base_url="http://docker",
        timeout=httpx.Timeout(60.0, connect=5.0),
    )


def _inspect(client: httpx.Client, name: str) -> Optional[Dict[str, Any]]:
    resp = client.get(f"/containers/{quote(name, safe='')}/json")
    if resp.status_code == 404:
        return None
    resp.raise_for_status()
    return resp.json()


# ---------------------------------------------------------------------------
# Settings, resolved once from the environment and this container itself
# ---------------------------------------------------------------------------


def _parse_bytes(value: str) -> int:
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*", value.lower())
    if not m:
        raise ValueError(f"not a size: {value!r}")
    factor = {"": 1, "k": 1024, "m": 1024**2, "g": 1024**3, "t": 1024**4}[m.group(2)]
    return int(float(m.group(1)) * factor)


def settings() -> Dict[str, Any]:
    """What every sandbox is created with. Read once; the parts that come from
    this container (image, compose project) need the Docker API."""
    if _settings:
        return _settings
    own: Dict[str, Any] = {}
    try:
        with _docker() as d:
            own = _inspect(d, socket.gethostname()) or {}
    except Exception as e:
        logger.warning("could not inspect this container: %s", e)
    labels = (own.get("Config") or {}).get("Labels") or {}
    project = labels.get("com.docker.compose.project") or "talos"
    image = os.getenv("TALOS_SANDBOX_IMAGE") or (own.get("Config") or {}).get("Image") or ""
    _settings.update(
        {
            "image": image,
            "network": os.getenv("TALOS_SANDBOX_NETWORK") or f"{project}_sandbox-net",
            "prefix": os.getenv("TALOS_SANDBOX_PREFIX") or f"{project}-sbx",
            "memory": _parse_bytes(os.getenv("TALOS_SANDBOX_MEM", "2g")),
            "nano_cpus": int(float(os.getenv("TALOS_SANDBOX_CPUS", "2")) * 1e9),
            "pids": int(os.getenv("TALOS_SANDBOX_PIDS", "512")),
            "max": int(os.getenv("TALOS_SANDBOX_MAX", "50")),
            "idle": max(0, int(os.getenv("TALOS_SANDBOX_IDLE_MINUTES", "0"))),
            "runtime": os.getenv("TALOS_SANDBOX_RUNTIME", "").strip(),
            "project": project,
            "network_mode": (
                "shared"
                if os.getenv("TALOS_SANDBOX_NETWORK_MODE", "").strip().lower() == "shared"
                else "per-sandbox"
            ),
            "subnet_pool": os.getenv("TALOS_SANDBOX_SUBNET_POOL", "10.213.0.0/16").strip(),
            "app_service": os.getenv("TALOS_SANDBOX_APP_SERVICE", "talos-app").strip(),
        }
    )
    if _settings["idle"]:
        _settings["idle"] = max(5, _settings["idle"])
    return _settings


# ---------------------------------------------------------------------------
# Accounts → containers
# ---------------------------------------------------------------------------


def container_name(account: str, prefix: str) -> str:
    """A Docker name that is valid, readable and unique per account."""
    slug = re.sub(r"[^a-z0-9]+", "-", account.lower()).strip("-")[:40] or "account"
    digest = hashlib.sha256(account.encode("utf-8")).hexdigest()[:10]
    return f"{prefix}-{slug}-{digest}"


def daemon_key(account: str) -> str:
    """The key of an account's daemon: derived, so nothing has to be stored,
    and different per account, so one sandbox cannot call another's daemon."""
    return hmac.new(MANAGER_KEY.encode(), f"sandbox:{account}".encode(), hashlib.sha256).hexdigest()


def _lock_for(account: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(account, threading.Lock())


def network_for(account: str, s: Dict[str, Any]) -> str:
    """The network an account's sandbox is on: its own, or the shared one."""
    if s.get("network_mode") == "shared":
        return s["network"]
    return f"{container_name(account, s['prefix'])}-net"


def _used_subnets(client: httpx.Client) -> List[Any]:
    resp = client.get("/networks")
    resp.raise_for_status()
    nets = []
    for net in resp.json():
        for cfg in (net.get("IPAM") or {}).get("Config") or []:
            try:
                nets.append(ipaddress.ip_network(cfg.get("Subnet", ""), strict=False))
            except ValueError:
                continue
    return nets


def _free_subnet(client: httpx.Client, pool: str) -> str:
    """A /28 from the pool that overlaps no network Docker has."""
    used = _used_subnets(client)
    for candidate in ipaddress.ip_network(pool, strict=False).subnets(new_prefix=28):
        if not any(candidate.overlaps(u) for u in used):
            return str(candidate)
    raise HTTPException(503, "No free address range for another sandbox network.")


def _app_containers(client: httpx.Client, s: Dict[str, Any]) -> List[str]:
    filters = json.dumps(
        {
            "label": [
                f"com.docker.compose.project={s['project']}",
                f"com.docker.compose.service={s['app_service']}",
            ]
        }
    )
    resp = client.get("/containers/json", params={"filters": filters})
    resp.raise_for_status()
    return [c["Id"] for c in resp.json() if c.get("Id")]


def ensure_network(client: httpx.Client, account: str, s: Dict[str, Any]) -> str:
    """Create the account's network if missing (internal: no route out)."""
    net = network_for(account, s)
    if s.get("network_mode") == "shared":
        return net
    if client.get(f"/networks/{quote(net, safe='')}").status_code == 200:
        return net
    with _subnet_lock:
        if client.get(f"/networks/{quote(net, safe='')}").status_code == 200:
            return net
        resp = client.post(
            "/networks/create",
            json={
                "Name": net,
                "Driver": "bridge",
                "Internal": True,
                "CheckDuplicate": True,
                "IPAM": {"Config": [{"Subnet": _free_subnet(client, s["subnet_pool"])}]},
                "Labels": {LABEL_MANAGER: s["prefix"], LABEL_ACCOUNT: account},
            },
        )
        if resp.status_code >= 400:
            raise HTTPException(502, f"Could not create the sandbox network: {resp.text[:300]}")
    logger.info("created network %s for %s", net, account)
    return net


def attach_app(client: httpx.Client, net: str, s: Dict[str, Any]) -> None:
    """Connect the app to the sandbox's network, so it can reach the daemon.
    Checked on every ensure: a recreated app container starts unconnected."""
    if s.get("network_mode") == "shared":
        return
    resp = client.get(f"/networks/{quote(net, safe='')}")
    if resp.status_code != 200:
        return
    present = set((resp.json().get("Containers") or {}).keys())
    for app_id in _app_containers(client, s):
        if app_id in present:
            continue
        r = client.post(f"/networks/{quote(net, safe='')}/connect", json={"Container": app_id})
        if r.status_code >= 400 and "already exists" not in r.text:
            raise HTTPException(502, f"Could not connect the app to {net}: {r.text[:300]}")


def create_config(account: str, s: Dict[str, Any]) -> Dict[str, Any]:
    """The container an account gets. Everything in it is fixed here; nothing
    from the request reaches it except the account name, in labels and names."""
    name = container_name(account, s["prefix"])
    env = [
        f"TALOS_SANDBOX_HOME_ROOT={HOME_ROOT}",
        f"TALOS_SANDBOX_STATE={STATE_DIR}/state.json",
        f"TALOS_SANDBOX_KEY={daemon_key(account)}",
    ]
    env += [f"{k}={os.environ[k]}" for k in _PASS_THROUGH_ENV if os.environ.get(k)]
    host: Dict[str, Any] = {
        "Memory": s["memory"],
        "MemorySwap": s["memory"],
        "NanoCpus": s["nano_cpus"],
        "PidsLimit": s["pids"],
        "SecurityOpt": ["no-new-privileges:true"],
        "CapDrop": CAP_DROP,
        "RestartPolicy": {"Name": "unless-stopped"},
        "Mounts": [
            {"Type": "volume", "Source": f"{name}-home", "Target": HOME_ROOT},
            {"Type": "volume", "Source": f"{name}-state", "Target": STATE_DIR},
        ],
    }
    if s["runtime"]:
        host["Runtime"] = s["runtime"]
    return {
        "Image": s["image"],
        "Hostname": "sandbox",
        "Env": env,
        "Labels": {LABEL_MANAGER: s["prefix"], LABEL_ACCOUNT: account},
        "Healthcheck": {
            "Test": [
                "CMD",
                "python3",
                "-c",
                f"import urllib.request; urllib.request.urlopen('http://127.0.0.1:{DAEMON_PORT}/health', timeout=3)",
            ],
            "Interval": 2_000_000_000,
            "Timeout": 5_000_000_000,
            "Retries": 3,
            "StartPeriod": 120_000_000_000,
        },
        "HostConfig": host,
        "NetworkingConfig": {"EndpointsConfig": {network_for(account, s): {"Aliases": [name]}}},
    }


def _running(client: httpx.Client, prefix: str) -> List[Dict[str, Any]]:
    filters = json.dumps({"label": [f"{LABEL_MANAGER}={prefix}"]})
    resp = client.get("/containers/json", params={"all": "1", "filters": filters})
    resp.raise_for_status()
    return resp.json()


def _image_id(client: httpx.Client, image: str) -> str:
    resp = client.get(f"/images/{quote(image, safe='')}/json")
    return resp.json().get("Id", "") if resp.status_code == 200 else ""


def ensure(account: str) -> Dict[str, str]:
    """Start the account's container if needed and wait until its daemon answers."""
    s = settings()
    name = container_name(account, s["prefix"])
    with _lock_for(account), _docker() as d:
        info = _inspect(d, name)
        if info is not None and not (info.get("State") or {}).get("Running"):
            # A stopped container on an older image is replaced; its volumes stay.
            wanted = _image_id(d, s["image"])
            if wanted and info.get("Image") and info["Image"] != wanted:
                d.delete(f"/containers/{quote(name, safe='')}", params={"force": "1"})
                logger.info("replacing sandbox %s: image changed", name)
                info = None
        if info is None:
            running = [c for c in _running(d, s["prefix"]) if c.get("State") == "running"]
            if len(running) >= s["max"]:
                raise HTTPException(503, "All sandboxes are in use; try again later.")
            ensure_network(d, account, s)
            resp = d.post(
                "/containers/create",
                params={"name": name},
                json=create_config(account, s),
            )
            if resp.status_code >= 400:
                raise HTTPException(502, f"Could not create the sandbox: {resp.text[:300]}")
            logger.info("created sandbox %s for %s", name, account)
            info = _inspect(d, name) or {}
        state = info.get("State") or {}
        if not state.get("Running"):
            resp = d.post(f"/containers/{quote(name, safe='')}/start")
            if resp.status_code not in (204, 304):
                raise HTTPException(502, f"Could not start the sandbox: {resp.text[:300]}")
            logger.info("started sandbox %s", name)
        deadline = time.monotonic() + _START_WAIT_SECONDS
        while True:
            state = ((_inspect(d, name) or {}).get("State")) or {}
            health = (state.get("Health") or {}).get("Status")
            if state.get("Running") and health == "healthy":
                break
            if not state.get("Running") and state.get("Status") in ("exited", "dead"):
                raise HTTPException(
                    502, f"The sandbox stopped while starting ({state.get('Status')})."
                )
            if time.monotonic() > deadline:
                raise HTTPException(504, "The sandbox did not get ready in time.")
            time.sleep(1.0)
        attach_app(d, network_for(account, s), s)
    _last_used[account] = time.monotonic()
    return {"url": f"http://{name}:{DAEMON_PORT}", "key": daemon_key(account), "name": name}


def remove(account: str, volumes: bool) -> bool:
    s = settings()
    name = container_name(account, s["prefix"])
    with _lock_for(account), _docker() as d:
        resp = d.delete(f"/containers/{quote(name, safe='')}", params={"force": "1"})
        found = resp.status_code != 404
        if resp.status_code not in (204, 404):
            raise HTTPException(502, f"Could not remove the sandbox: {resp.text[:300]}")
        if s.get("network_mode") != "shared":
            net = network_for(account, s)
            info = d.get(f"/networks/{quote(net, safe='')}")
            if info.status_code == 200:
                for cid in (info.json().get("Containers") or {}).keys():
                    d.post(
                        f"/networks/{quote(net, safe='')}/disconnect",
                        json={"Container": cid, "Force": True},
                    )
                d.delete(f"/networks/{quote(net, safe='')}")
        if volumes:
            for suffix in ("home", "state"):
                d.delete(f"/volumes/{quote(f'{name}-{suffix}', safe='')}")
    _last_used.pop(account, None)
    logger.info("removed sandbox %s (volumes=%s)", name, volumes)
    return found


def stop_idle(now: Optional[float] = None) -> List[str]:
    """Stop running sandboxes nobody used for the idle time. Files stay."""
    s = settings()
    if not s["idle"]:
        return []
    now = time.monotonic() if now is None else now
    stopped = []
    with _docker() as d:
        for c in _running(d, s["prefix"]):
            account = (c.get("Labels") or {}).get(LABEL_ACCOUNT, "")
            if c.get("State") != "running" or not account:
                continue
            # A sandbox running when this service started counts as just used.
            last = _last_used.setdefault(account, now)
            if now - last < s["idle"] * 60:
                continue
            with _lock_for(account):
                if now - _last_used.get(account, now) < s["idle"] * 60:
                    continue
                name = container_name(account, s["prefix"])
                d.post(f"/containers/{quote(name, safe='')}/stop", params={"t": "10"})
                stopped.append(name)
    for name in stopped:
        logger.info("stopped idle sandbox %s", name)
    return stopped


def replace_outdated() -> List[str]:
    """Remove the sandboxes whose container runs an older image than the one
    configured. Their volumes stay; the next use creates them anew."""
    s = settings()
    removed = []
    with _docker() as d:
        wanted = _image_id(d, s["image"])
        if not wanted:
            return []
        for c in _running(d, s["prefix"]):
            account = (c.get("Labels") or {}).get(LABEL_ACCOUNT, "")
            if account and c.get("ImageID") and c["ImageID"] != wanted:
                with _lock_for(account):
                    name = container_name(account, s["prefix"])
                    d.delete(f"/containers/{quote(name, safe='')}", params={"force": "1"})
                removed.append(name)
    for name in removed:
        logger.info("removed sandbox %s: image changed (files kept)", name)
    return removed


def _idle_loop() -> None:
    while True:
        time.sleep(60)
        try:
            stop_idle()
        except Exception as e:
            logger.warning("idle check failed: %s", e)


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------


@app.middleware("http")
async def _require_key(request: Request, call_next):
    from fastapi.responses import JSONResponse

    if request.url.path == "/health":
        return await call_next(request)
    if not MANAGER_KEY:
        return JSONResponse({"detail": "TALOS_SANDBOX_MANAGER_KEY is not set"}, status_code=503)
    sent = request.headers.get("x-talos-sandbox-manager-key", "")
    if not hmac.compare_digest(sent, MANAGER_KEY):
        return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


@app.on_event("startup")
def _start() -> None:
    if not MANAGER_KEY:
        logger.error("TALOS_SANDBOX_MANAGER_KEY is not set: every request will be refused")
    threading.Thread(target=_idle_loop, name="idle-sandboxes", daemon=True).start()
    if os.getenv("TALOS_SANDBOX_REPLACE_OUTDATED", "true").lower() not in ("0", "false", "no"):

        def _replace() -> None:
            try:
                replace_outdated()
            except Exception as e:
                logger.warning("could not replace outdated sandboxes: %s", e)

        threading.Thread(target=_replace, name="outdated-sandboxes", daemon=True).start()


@app.get("/health")
def health() -> Dict[str, Any]:
    return {"ok": True}


@app.get("/info")
def info() -> Dict[str, Any]:
    s = settings()
    if s.get("network_mode") != "shared":
        return {
            "network_mode": "per-sandbox",
            "subnets": [s["subnet_pool"]],
            "prefix": s["prefix"],
            "image": s["image"],
        }
    subnets: List[str] = []
    try:
        with _docker() as d:
            resp = d.get(f"/networks/{quote(s['network'], safe='')}")
            if resp.status_code == 200:
                subnets = [
                    c.get("Subnet")
                    for c in (resp.json().get("IPAM") or {}).get("Config") or []
                    if c.get("Subnet")
                ]
    except Exception as e:
        logger.warning("network lookup failed: %s", e)
    return {"network": s["network"], "subnets": subnets, "prefix": s["prefix"], "image": s["image"]}


def _volume_sizes(client: httpx.Client) -> Dict[str, int]:
    """Volume name -> bytes, as Docker counts them (it walks the volumes, so
    this takes a moment on a big host)."""
    try:
        resp = client.get("/system/df", params={"type": "volume"}, timeout=120.0)
        resp.raise_for_status()
    except Exception as e:
        logger.warning("volume sizes unavailable: %s", e)
        return {}
    out = {}
    for vol in resp.json().get("Volumes") or []:
        size = (vol.get("UsageData") or {}).get("Size")
        if isinstance(size, int) and size >= 0:
            out[vol.get("Name", "")] = size
    return out


@app.get("/sandboxes")
def list_sandboxes(sizes: bool = False) -> Dict[str, Any]:
    """Every sandbox of this installation, running or not. With sizes=true
    also the bytes in its home volume, without starting it."""
    s = settings()
    with _docker() as d:
        rows = _running(d, s["prefix"])
        volumes = _volume_sizes(d) if sizes else {}
    out = []
    for c in rows:
        name = (c.get("Names") or [""])[0].lstrip("/")
        row = {
            "account": (c.get("Labels") or {}).get(LABEL_ACCOUNT, ""),
            "name": name,
            "state": c.get("State"),
            "status": c.get("Status"),
        }
        if sizes:
            row["home_bytes"] = volumes.get(f"{name}-home")
        out.append(row)
    return {"sandboxes": out}


@app.post("/sandboxes/cleanup")
def cleanup(body: dict = Body(...)) -> Dict[str, Any]:
    """Remove the sandboxes (with their files) of accounts starting with
    `prefix` that are not in `keep`. An empty prefix is refused: that would be
    every account."""
    prefix = str(body.get("prefix") or "")
    if not prefix:
        raise HTTPException(400, "prefix is required")
    keep = {str(k) for k in body.get("keep") or []}
    s = settings()
    with _docker() as d:
        rows = _running(d, s["prefix"])
    removed = []
    for c in rows:
        account = (c.get("Labels") or {}).get(LABEL_ACCOUNT, "")
        if account.startswith(prefix) and account not in keep:
            remove(account, volumes=True)
            removed.append(account)
    return {"removed": removed}


@app.post("/sandboxes/{account:path}")
def ensure_route(account: str) -> Dict[str, str]:
    if not account or len(account) > 200:
        raise HTTPException(400, "account name missing or too long")
    return ensure(account)


@app.delete("/sandboxes/{account:path}")
def remove_route(account: str, volumes: bool = False) -> Dict[str, Any]:
    return {"removed": remove(account, volumes)}
