"""Read container logs through the Docker Engine API.

Talos never mounts the Docker socket itself. The optional overlay
``docker-compose.monitoring.yml`` starts a socket proxy that allows only
read requests on containers; Talos reaches it at ``DOCKER_API_URL``
(default ``http://docker-proxy:2375`` when the overlay is in use).

Only two calls are used: list containers and fetch a log tail. Container
inspection (which shows environment variables, and so tokens) is never
requested and never passed on to the browser.
"""

from __future__ import annotations

import logging
import os
import re
import struct
from typing import Any, Dict, List, Optional

import httpx

logger = logging.getLogger(__name__)

_API_VERSION = "v1.41"
_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_TS = re.compile(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))\s?")
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

# Words that mark a container as a model server when its image or command
# says so. Used only to sort and preselect; every container stays listed.
_MODEL_HINTS = (
    "vllm",
    "sglang",
    "llama.cpp",
    "llama-server",
    "ollama",
    "tgi",
    "text-generation",
    "lmdeploy",
    "tensorrt",
)


def api_url() -> str:
    """The admin setting wins; the env var is the deploy-time default."""
    url = ""
    try:
        from src.settings import get_setting

        url = str(get_setting("monitoring_docker_url", "") or "")
    except Exception:
        pass
    return (url or os.getenv("DOCKER_API_URL") or "").strip().rstrip("/")


def enabled() -> bool:
    return bool(api_url())


def demux(raw: bytes) -> str:
    """Turn Docker's multiplexed log stream into text.

    Containers without a TTY send frames of an 8-byte header (stream type,
    3 zero bytes, big-endian length) followed by the payload. Containers
    with a TTY send plain bytes, which is what is returned when the data does
    not start with a valid header.
    """
    if len(raw) >= 8 and raw[0] in (0, 1, 2) and raw[1:4] == b"\x00\x00\x00":
        parts: List[bytes] = []
        i = 0
        n = len(raw)
        while i + 8 <= n:
            stream = raw[i]
            if stream not in (0, 1, 2) or raw[i + 1 : i + 4] != b"\x00\x00\x00":
                parts.append(raw[i:])
                break
            (size,) = struct.unpack(">I", raw[i + 4 : i + 8])
            parts.append(raw[i + 8 : i + 8 + size])
            i += 8 + size
        data = b"".join(parts)
    else:
        data = raw
    return data.decode("utf-8", errors="replace")


def split_lines(text: str) -> List[Dict[str, str]]:
    """Split a log tail into ``{"ts", "text"}`` rows with ANSI colors removed.

    vLLM rewrites progress bars with carriage returns; only the last state of
    such a line is kept.
    """
    rows: List[Dict[str, str]] = []
    # split("\n"), not splitlines(): the latter also splits on "\r" and would
    # turn every redraw of a progress bar into a line of its own.
    for line in text.split("\n"):
        line = line.rstrip("\r")
        if "\r" in line:
            line = line.rsplit("\r", 1)[-1] or line.replace("\r", "")
        ts = ""
        m = _TS.match(line)
        if m:
            ts = m.group(1)
            line = line[m.end() :]
        line = _ANSI.sub("", line)
        if not line.strip() and not ts:
            continue
        rows.append({"ts": ts, "text": line})
    return rows


def _is_model_container(info: Dict[str, Any]) -> bool:
    hay = " ".join(str(info.get(k) or "") for k in ("Image", "Command")).lower()
    return any(h in hay for h in _MODEL_HINTS)


def _ports(info: Dict[str, Any]) -> List[int]:
    out: List[int] = []
    for p in info.get("Ports") or []:
        for key in ("PublicPort", "PrivatePort"):
            val = p.get(key)
            if isinstance(val, int) and val not in out:
                out.append(val)
    return out


async def list_containers() -> List[Dict[str, Any]]:
    """Running and stopped containers, model servers first."""
    base = api_url()
    if not base:
        return []
    async with httpx.AsyncClient(timeout=5.0) as client:
        resp = await client.get(f"{base}/{_API_VERSION}/containers/json", params={"all": "true"})
        resp.raise_for_status()
        items = resp.json() or []
    out: List[Dict[str, Any]] = []
    for info in items:
        names = [n.lstrip("/") for n in (info.get("Names") or []) if n]
        name = names[0] if names else (info.get("Id") or "")[:12]
        labels = info.get("Labels") or {}
        out.append(
            {
                "id": (info.get("Id") or "")[:12],
                "name": name,
                "image": info.get("Image") or "",
                "state": info.get("State") or "",
                "status": info.get("Status") or "",
                "project": labels.get("com.docker.compose.project") or "",
                "service": labels.get("com.docker.compose.service") or "",
                "ports": _ports(info),
                "model_server": _is_model_container(info),
            }
        )
    out.sort(key=lambda c: (not c["model_server"], c["state"] != "running", c["name"]))
    return out


async def read_logs(
    container: str, *, tail: int = 300, since: Optional[float] = None
) -> Dict[str, Any]:
    """Return the last ``tail`` lines of ``container`` (name or id).

    ``since`` is a Unix time in seconds; with it only newer lines come back,
    which is how the page follows the log without re-reading everything.
    """
    base = api_url()
    if not base:
        raise RuntimeError("DOCKER_API_URL is not set")
    if not _SAFE_ID.match(container or ""):
        raise ValueError("invalid container name")
    tail = max(1, min(int(tail or 300), 5000))
    params: Dict[str, str] = {
        "stdout": "1",
        "stderr": "1",
        "timestamps": "1",
        "tail": str(tail),
    }
    if since:
        params["since"] = f"{float(since):.6f}"
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(f"{base}/{_API_VERSION}/containers/{container}/logs", params=params)
        if resp.status_code == 404:
            raise LookupError(f"container {container} not found")
        resp.raise_for_status()
        raw = resp.content
    return {"container": container, "lines": split_lines(demux(raw))}
