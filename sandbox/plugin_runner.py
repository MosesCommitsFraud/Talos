"""Talos plugin runner: keeps the containers of installed agent plugins running.

An agent plugin (https://agent-plugins.org) can bring an MCP server that is
started with ``docker run``. Some of these are services in their own right: they
have to run all the time, not only while a chat uses them. This service runs
each of them in a container of its own and passes MCP messages to it.

Why a separate service: starting containers needs the Docker socket, and
whoever holds it controls the host. The app is reachable from outside and must
not hold it. This service is reachable only from the app over a network of
their own, requires a key, and does not run a ``docker run`` line as it comes:
the app names image, arguments, variables and volumes, everything else is fixed
here (no host folders, no ports, no privileges, a network apart from Talos').

API (header ``X-Talos-Plugin-Runner-Key``):

* ``GET /plugins``: the containers and their state.
* ``PUT /plugins/{name}`` ``{"image", "args", "env", "volumes"}``: fetch the
  image if it is missing, then create the container anew and start it.
* ``POST /plugins/{name}/start`` and ``/stop``.
* ``DELETE /plugins/{name}``: remove the container. Its volumes stay.
* ``POST /plugins/{name}/rpc`` ``{"method", "params"}``: one MCP request.
* ``GET /health``: no key needed.

Configuration (environment):

* ``TALOS_PLUGIN_RUNNER_KEY`` (required): shared with the app.
* ``TALOS_PLUGIN_IMAGES``: comma-separated beginnings of image names that may
  run. Nothing else is started, whatever the app asks for.
* ``TALOS_PLUGIN_PREFIX``: name prefix of containers, volumes and the network;
  default ``<compose project>-plugin``.
* ``TALOS_PLUGIN_MEM`` (512m), ``TALOS_PLUGIN_CPUS`` (1), ``TALOS_PLUGIN_PIDS``
  (256): limits per container.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import re
import socket
import struct
import threading
import time
import uuid
from typing import Any, Dict, Iterator, List, Optional
from urllib.parse import quote

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

logger = logging.getLogger("talos.plugins")
logging.basicConfig(level=logging.INFO)

DOCKER_SOCKET = os.getenv("TALOS_DOCKER_SOCKET", "/var/run/docker.sock")
RUNNER_KEY = os.getenv("TALOS_PLUGIN_RUNNER_KEY", "").strip()
LABEL_RUNNER = "talos.plugin.runner"
LABEL_PLUGIN = "talos.plugin.name"
PULL_TIMEOUT = 900.0
RPC_TIMEOUT = 120.0
MAX_MESSAGE = 16 * 1024 * 1024
MCP_VERSION = "2025-06-18"

_NAME = re.compile(r"[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?")
# Registry host, path, then a tag or digest: "whatever is newest" is not accepted.
_IMAGE = re.compile(
    r"[a-z0-9][a-z0-9.-]*(?::\d+)?(?:/[a-z0-9][a-z0-9._-]*)+"
    r"(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})"
)
_VOLUME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,62}")
_VARIABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")

app = FastAPI(title="Talos Plugin Runner", version="0.1.0")

_locks: Dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()
_settings: Dict[str, Any] = {}


class Volume(BaseModel):
    name: str
    path: str
    read_only: bool = False


class Spec(BaseModel):
    image: str
    args: List[str] = []
    env: Dict[str, str] = {}
    volumes: List[Volume] = []


class Rpc(BaseModel):
    method: str
    params: Dict[str, Any] = {}


# ---------------------------------------------------------------------------
# Docker
# ---------------------------------------------------------------------------


def _docker(timeout: float = 60.0) -> httpx.Client:
    return httpx.Client(
        transport=httpx.HTTPTransport(uds=DOCKER_SOCKET),
        base_url="http://docker",
        timeout=httpx.Timeout(timeout, connect=5.0),
    )


def _inspect(client: httpx.Client, name: str) -> Optional[Dict[str, Any]]:
    resp = client.get(f"/containers/{quote(name, safe='')}/json")
    if resp.status_code == 404:
        return None
    resp.raise_for_status()
    return resp.json()


def _refused(what: str, resp: httpx.Response) -> HTTPException:
    try:
        text = resp.json().get("message") or resp.text
    except ValueError:
        text = resp.text
    return HTTPException(502, f"{what}: {text[:400]}")


def _bytes(value: str) -> int:
    m = re.fullmatch(r"\s*(\d+)\s*([kmg]?)b?\s*", value.lower())
    if not m:
        raise ValueError(f"not a size: {value!r}")
    return int(m.group(1)) * {"": 1, "k": 1024, "m": 1024**2, "g": 1024**3}[m.group(2)]


def settings() -> Dict[str, Any]:
    if _settings:
        return _settings
    prefix = os.getenv("TALOS_PLUGIN_PREFIX", "").strip()
    if not prefix:
        # Not cached on failure: a wrong prefix would start a second set of containers.
        with _docker() as d:
            own = _inspect(d, socket.gethostname()) or {}
        labels = (own.get("Config") or {}).get("Labels") or {}
        prefix = f"{labels.get('com.docker.compose.project') or 'talos'}-plugin"
    _settings.update(
        {
            "prefix": prefix,
            "images": [
                p.strip() for p in os.getenv("TALOS_PLUGIN_IMAGES", "").split(",") if p.strip()
            ],
            "memory": _bytes(os.getenv("TALOS_PLUGIN_MEM", "512m")),
            "nano_cpus": int(float(os.getenv("TALOS_PLUGIN_CPUS", "1")) * 1e9),
            "pids": int(os.getenv("TALOS_PLUGIN_PIDS", "256")),
        }
    )
    return _settings


def _lock_for(name: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(name, threading.Lock())


def _container(name: str) -> str:
    if not _NAME.fullmatch(name):
        raise HTTPException(400, f"Not a plugin name: {name}")
    return f"{settings()['prefix']}-{name}"


# ---------------------------------------------------------------------------
# From a request to a container
# ---------------------------------------------------------------------------


def check(spec: Spec, images: List[str]) -> None:
    """Refuse what this service does not do. The app checked before; this is the
    side that holds the Docker socket, so it does not rely on that."""
    if not _IMAGE.fullmatch(spec.image):
        raise HTTPException(400, f"The image needs a registry and a version: {spec.image}")
    if not any(spec.image.startswith(p) for p in images):
        raise HTTPException(
            403, f"{spec.image} is not among the allowed images (TALOS_PLUGIN_IMAGES)."
        )
    for v in spec.volumes:
        if not _VOLUME.fullmatch(v.name):
            raise HTTPException(400, f"Only named volumes can be used, not {v.name}")
        parts = v.path.split("/")
        if not v.path.startswith("/") or v.path == "/" or ".." in parts or ":" in v.path:
            raise HTTPException(400, f"Not a folder in the container: {v.path}")
    for key, value in spec.env.items():
        if not _VARIABLE.fullmatch(key) or "\x00" in value:
            raise HTTPException(400, f"Not a variable: {key}")


def create_config(name: str, spec: Spec, s: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "Image": spec.image,
        "Cmd": spec.args,
        "Env": [f"{k}={v}" for k, v in spec.env.items()],
        "Labels": {LABEL_RUNNER: s["prefix"], LABEL_PLUGIN: name},
        # MCP over stdio. The input stays open when nobody is attached, otherwise
        # the server would take the end of a call for the end of its work.
        "OpenStdin": True,
        "StdinOnce": False,
        "Tty": False,
        "HostConfig": {
            "Memory": s["memory"],
            "MemorySwap": s["memory"],
            "NanoCpus": s["nano_cpus"],
            "PidsLimit": s["pids"],
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges:true"],
            "ReadonlyRootfs": True,
            "Tmpfs": {"/tmp": "size=64m"},
            "RestartPolicy": {"Name": "unless-stopped"},
            "NetworkMode": f"{s['prefix']}-net",
            # Model servers on this machine, as for the app itself.
            "ExtraHosts": ["host.docker.internal:host-gateway"],
            "LogConfig": {"Type": "json-file", "Config": {"max-size": "5m", "max-file": "2"}},
            "Mounts": [
                {
                    "Type": "volume",
                    # Under this plugin's name: it can not ask for a volume of
                    # Talos or of another plugin.
                    "Source": f"{s['prefix']}-{name}-{v.name}",
                    "Target": v.path,
                    "ReadOnly": v.read_only,
                }
                for v in spec.volumes
            ],
        },
    }


def _ensure_network(client: httpx.Client, s: Dict[str, Any]) -> None:
    """A network with a way out, but not the one of Qdrant, Redis and the rest of
    Talos, and without a way from plugin to plugin."""
    net = f"{s['prefix']}-net"
    if client.get(f"/networks/{quote(net, safe='')}").status_code == 200:
        return
    resp = client.post(
        "/networks/create",
        json={
            "Name": net,
            "Driver": "bridge",
            "CheckDuplicate": True,
            "Options": {"com.docker.network.bridge.enable_icc": "false"},
            "Labels": {LABEL_RUNNER: s["prefix"]},
        },
    )
    if resp.status_code >= 400 and resp.status_code != 409:
        raise _refused("Could not create the plugin network", resp)


def _ensure_image(image: str) -> None:
    """Fetch the image unless it is there already (also when built on this host)."""
    with _docker(PULL_TIMEOUT) as d:
        if d.get(f"/images/{quote(image, safe='')}/json").status_code == 200:
            return
        logger.info("fetching %s", image)
        with d.stream("POST", "/images/create", params={"fromImage": image}) as resp:
            if resp.status_code >= 400:
                resp.read()
                raise _refused(f"Could not fetch {image}", resp)
            # Trouble in the middle comes as a line of the stream, with status 200.
            for line in resp.iter_lines():
                if '"error"' in line:
                    try:
                        error = json.loads(line).get("error")
                    except ValueError:
                        continue
                    if error:
                        raise HTTPException(502, f"Could not fetch {image}: {error[:400]}")


def _start(client: httpx.Client, container: str) -> None:
    resp = client.post(f"/containers/{quote(container, safe='')}/start")
    if resp.status_code == 404:
        raise HTTPException(404, "This plugin has no container yet.")
    if resp.status_code not in (204, 304):
        raise _refused("Could not start the plugin", resp)


def apply(name: str, spec: Spec) -> Dict[str, Any]:
    s = settings()
    container = _container(name)
    check(spec, s["images"])
    with _lock_for(name):
        # Before the old container goes: without the image it keeps running.
        _ensure_image(spec.image)
        with _docker() as d:
            _ensure_network(d, s)
            if _inspect(d, container):
                # Asked to stop first, so a database is closed properly.
                d.post(f"/containers/{quote(container, safe='')}/stop", params={"t": "10"})
                d.delete(f"/containers/{quote(container, safe='')}", params={"force": "1"})
            resp = d.post(
                "/containers/create",
                params={"name": container},
                json=create_config(name, spec, s),
            )
            if resp.status_code >= 400:
                raise _refused("Could not create the plugin's container", resp)
            _start(d, container)
            logger.info("started %s with %s", container, spec.image)
            time.sleep(1.5)  # long enough to notice one that gives up right away
            return _state(d, _inspect(d, container) or {})


def _frames(data: bytes) -> Iterator[bytes]:
    """The parts of a Docker stream without terminal: 8 bytes of header each."""
    while len(data) >= 8:
        size = struct.unpack(">I", data[4:8])[0]
        yield data[8 : 8 + size]
        data = data[8 + size :]


def _state(client: httpx.Client, info: Dict[str, Any]) -> Dict[str, Any]:
    state = info.get("State") or {}
    out = {
        "name": ((info.get("Config") or {}).get("Labels") or {}).get(LABEL_PLUGIN, ""),
        "image": (info.get("Config") or {}).get("Image", ""),
        "state": state.get("Status", "unknown"),
        "since": state.get("StartedAt", ""),
        "log": "",
    }
    if state.get("Status") in ("restarting", "dead") or state.get("ExitCode"):
        # Only what the program says about itself, not the MCP answers on stdout.
        resp = client.get(
            f"/containers/{info['Id']}/logs", params={"stderr": "1", "stdout": "0", "tail": "15"}
        )
        if resp.status_code == 200:
            out["log"] = b"".join(_frames(resp.content)).decode("utf-8", "replace")[-3000:]
    return out


# ---------------------------------------------------------------------------
# MCP over the container's stdin and stdout
# ---------------------------------------------------------------------------


def _dial() -> socket.socket:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(DOCKER_SOCKET)
    return s


class Stdio:
    """Attached to a running container: Docker turns the HTTP connection into a
    two-way stream, which httpx has no way to use."""

    def __init__(self, container: str, timeout: float):
        self.deadline = time.monotonic() + timeout
        self.raw = b""  # as it comes from Docker, in frames
        self.text = b""  # stdout of the container
        self.sock = _dial()
        try:
            self.sock.sendall(
                f"POST /containers/{quote(container, safe='')}/attach?stream=1&stdin=1&stdout=1"
                " HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n"
                "Content-Length: 0\r\n\r\n".encode()
            )
            while b"\r\n\r\n" not in self.raw:
                self._read()
            head, self.raw = self.raw.split(b"\r\n\r\n", 1)
            if head.split(b" ")[1:2] not in ([b"101"], [b"200"]):
                raise HTTPException(502, "Docker did not connect to the plugin.")
        except BaseException:
            self.sock.close()
            raise

    def _read(self) -> None:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise HTTPException(504, "The plugin did not answer in time.")
        self.sock.settimeout(left)
        try:
            part = self.sock.recv(65536)
        except TimeoutError:
            raise HTTPException(504, "The plugin did not answer in time.")
        if not part:
            raise HTTPException(502, "The plugin stopped before it answered.")
        self.raw += part
        if len(self.raw) + len(self.text) > MAX_MESSAGE:
            raise HTTPException(502, "The plugin's answer is too large.")

    def _line(self) -> bytes:
        while b"\n" not in self.text:
            while len(self.raw) < 8 or len(self.raw) < 8 + struct.unpack(">I", self.raw[4:8])[0]:
                self._read()
            size = struct.unpack(">I", self.raw[4:8])[0]
            self.text += self.raw[8 : 8 + size]
            self.raw = self.raw[8 + size :]
        line, self.text = self.text.split(b"\n", 1)
        return line

    def send(self, message: Dict[str, Any]) -> None:
        self.sock.settimeout(max(0.1, self.deadline - time.monotonic()))
        self.sock.sendall(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")

    def ask(self, method: str, params: Dict[str, Any]) -> Any:
        # An own id: a late answer to an earlier call that gave up is not taken for this one's.
        rid = uuid.uuid4().hex
        self.send({"id": rid, "method": method, "params": params})
        while True:
            try:
                msg = json.loads(self._line())
            except ValueError:
                continue  # the rest of a line that began before this call
            if not isinstance(msg, dict) or msg.get("id") != rid or "method" in msg:
                continue
            if "error" in msg:
                error = msg["error"] if isinstance(msg["error"], dict) else {}
                raise HTTPException(502, f"The plugin refused: {str(error.get('message'))[:400]}")
            return msg.get("result")

    def close(self) -> None:
        self.sock.close()


def rpc(name: str, method: str, params: Dict[str, Any], timeout: float = RPC_TIMEOUT) -> Any:
    container = _container(name)
    with _lock_for(name):
        with _docker() as d:
            info = _inspect(d, container)
        if not ((info or {}).get("State") or {}).get("Running"):
            raise HTTPException(409, "The plugin is not running.")
        io = Stdio(container, timeout)
        try:
            io.ask(
                "initialize",
                {
                    "protocolVersion": MCP_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "talos", "version": app.version},
                },
            )
            io.send({"method": "notifications/initialized"})
            return io.ask(method, params)
        finally:
            io.close()


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------


@app.middleware("http")
async def _require_key(request: Request, call_next):
    if request.url.path != "/health":
        if not RUNNER_KEY:
            return JSONResponse({"detail": "TALOS_PLUGIN_RUNNER_KEY is not set"}, status_code=503)
        sent = request.headers.get("x-talos-plugin-runner-key", "")
        if not hmac.compare_digest(sent.encode(), RUNNER_KEY.encode()):
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


@app.exception_handler(httpx.HTTPError)
async def _docker_trouble(request: Request, exc: httpx.HTTPError):
    logger.warning("Docker: %r", exc)
    return JSONResponse({"detail": f"Docker did not answer: {exc}"}, status_code=502)


@app.get("/health")
def health() -> Dict[str, Any]:
    return {"ok": True}


@app.get("/plugins")
def list_plugins() -> Dict[str, Any]:
    s = settings()
    filters = json.dumps({"label": [f"{LABEL_RUNNER}={s['prefix']}"]})
    with _docker() as d:
        resp = d.get("/containers/json", params={"all": "1", "filters": filters})
        resp.raise_for_status()
        found = [_inspect(d, c["Id"]) for c in resp.json()]
        return {"images": s["images"], "plugins": [_state(d, i) for i in found if i]}


@app.put("/plugins/{name}")
def put_plugin(name: str, spec: Spec) -> Dict[str, Any]:
    return apply(name, spec)


@app.post("/plugins/{name}/start")
def start_plugin(name: str) -> Dict[str, Any]:
    container = _container(name)
    with _lock_for(name), _docker() as d:
        _start(d, container)
        return _state(d, _inspect(d, container) or {})


@app.post("/plugins/{name}/stop")
def stop_plugin(name: str) -> Dict[str, Any]:
    container = _container(name)
    with _lock_for(name), _docker() as d:
        resp = d.post(f"/containers/{quote(container, safe='')}/stop", params={"t": "10"})
        if resp.status_code not in (204, 304, 404):
            raise _refused("Could not stop the plugin", resp)
        return {"ok": True}


@app.delete("/plugins/{name}")
def delete_plugin(name: str) -> Dict[str, Any]:
    container = _container(name)
    with _lock_for(name), _docker() as d:
        d.post(f"/containers/{quote(container, safe='')}/stop", params={"t": "10"})
        resp = d.delete(f"/containers/{quote(container, safe='')}", params={"force": "1"})
        if resp.status_code not in (204, 404):
            raise _refused("Could not remove the plugin", resp)
        logger.info("removed %s (volumes kept)", container)
        return {"ok": True}


@app.post("/plugins/{name}/rpc")
def rpc_route(name: str, body: Rpc) -> Dict[str, Any]:
    return {"result": rpc(name, body.method, body.params)}
