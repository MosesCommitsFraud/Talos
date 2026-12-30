import asyncio
import json
import logging
import os
import socket
import struct
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

# Cache for discovered hosts
_hosts_cache: List[str] = []
_hosts_cache_time: float = 0
_HOSTS_CACHE_TTL = 60  # seconds

# Quick list for hosts other than our own: scanning every port of a LAN or
# tailnet machine is slow behind a firewall and looks like an attack to an IDS.
# vLLM/llama.cpp/SGLang usually sit on 8000-8020, LM Studio on 1234, Ollama on
# 11434; an endpoint elsewhere on those hosts is added by URL.
_REMOTE_PORTS = list(range(8000, 8021)) + [1234, 11434]

# Our own host gets every port: closed ports answer at once there, so a full
# TCP connect scan takes seconds and finds a model server on any port.
_SCAN_CONCURRENCY = 1000
_SCAN_TIMEOUT = 0.3
_DISCOVERY_TTL = 300  # seconds; the settings button can force a fresh scan


def _parse_tailscale_status(raw: str) -> Dict[str, Any]:
    try:
        data = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _first_tailscale_ipv4(value: Any) -> Optional[str]:
    if not isinstance(value, list):
        return None
    for ip in value:
        if isinstance(ip, str) and "." in ip:
            return ip
    return None


def discover_tailscale_hosts() -> List[str]:
    """Discover online Tailscale peers, returning their IPv4 addresses."""
    global _hosts_cache, _hosts_cache_time

    now = time.time()
    if _hosts_cache and (now - _hosts_cache_time) < _HOSTS_CACHE_TTL:
        return list(_hosts_cache)

    hosts = []
    try:
        result = subprocess.run(
            ["tailscale", "status", "--json"], capture_output=True, text=True, timeout=5
        )
        if result.returncode != 0:
            return hosts

        data = _parse_tailscale_status(result.stdout)
        if not data:
            return hosts

        # Add self
        self_data = data.get("Self") if isinstance(data.get("Self"), dict) else {}
        self_ip = _first_tailscale_ipv4(self_data.get("TailscaleIPs"))
        if self_ip:
            hosts.append(self_ip)

        # Add online peers (skip funnel-ingress-nodes and android devices)
        peers = data.get("Peer") if isinstance(data.get("Peer"), dict) else {}
        for peer in peers.values():
            if not isinstance(peer, dict):
                continue
            if not peer.get("Online"):
                continue
            hostname = peer.get("HostName", "")
            if hostname == "funnel-ingress-node":
                continue
            os_name = peer.get("OS", "")
            if os_name == "android":
                continue
            peer_ip = _first_tailscale_ipv4(peer.get("TailscaleIPs"))
            if peer_ip:
                hosts.append(peer_ip)

        _hosts_cache = hosts
        _hosts_cache_time = now
        logger.info(f"Tailscale discovery found {len(hosts)} hosts: {hosts}")
    except FileNotFoundError:
        logger.debug("tailscale command not found")
    except Exception as e:
        logger.warning(f"Tailscale discovery failed: {e}")

    return hosts


# ---------------------------------------------------------------------------
# Our own host, found without configuration
# ---------------------------------------------------------------------------


def parse_default_gateway(route_table: str) -> Optional[str]:
    """The IPv4 default gateway from the text of ``/proc/net/route``.

    Inside a Docker container that is the Docker host, where model servers in
    other containers publish their ports."""
    for line in (route_table or "").splitlines()[1:]:
        fields = line.split()
        if len(fields) < 3 or fields[1] != "00000000":
            continue
        try:
            # Little-endian hex, e.g. 0100A8C0 -> 192.168.0.1
            return socket.inet_ntoa(struct.pack("<L", int(fields[2], 16)))
        except (ValueError, struct.error, OSError):
            continue
    return None


def in_container() -> bool:
    if os.path.exists("/.dockerenv"):
        return True
    try:
        with open("/proc/1/cgroup", encoding="utf-8") as fh:
            return any(t in fh.read() for t in ("docker", "containerd", "kubepods"))
    except OSError:
        return False


def _resolve_ipv4(host: str) -> Optional[str]:
    try:
        return socket.getaddrinfo(host, None, socket.AF_INET)[0][4][0]
    except (OSError, IndexError):
        return None


def own_host() -> Optional[Dict[str, str]]:
    """``{"scan": ip, "name": hostname-to-save}`` for the machine Talos runs on.

    In a container: the default gateway (the Docker host). It is saved as
    ``host.docker.internal`` when that name points at the same address, so a
    re-created Docker network with a new subnet doesn't break saved endpoints.
    On a native install: loopback."""
    if not in_container():
        return {"scan": "127.0.0.1", "name": "localhost"}
    gateway = None
    try:
        with open("/proc/net/route", encoding="utf-8") as fh:
            gateway = parse_default_gateway(fh.read())
    except OSError:
        pass
    docker_host = _resolve_ipv4("host.docker.internal")
    if gateway and docker_host == gateway:
        return {"scan": gateway, "name": "host.docker.internal"}
    if gateway:
        return {"scan": gateway, "name": gateway}
    if docker_host:
        return {"scan": docker_host, "name": "host.docker.internal"}
    return None


async def _scan_ports(host: str, ports: Iterable[int], concurrency: int, timeout: float):
    sem = asyncio.Semaphore(concurrency)
    found: List[int] = []

    async def one(port: int) -> None:
        async with sem:
            try:
                _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
            except Exception:
                return
            found.append(port)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    await asyncio.gather(*(one(p) for p in ports))
    return sorted(found)


def scan_open_ports(
    host: str,
    ports: Iterable[int] = range(1, 65536),
    concurrency: int = _SCAN_CONCURRENCY,
    timeout: float = _SCAN_TIMEOUT,
) -> List[int]:
    """TCP ports on ``host`` that accept a connection."""
    started = time.time()
    try:
        found = asyncio.run(_scan_ports(host, list(ports), concurrency, timeout))
    except Exception as e:
        logger.warning("port scan of %s failed: %s", host, e)
        return []
    logger.info("port scan of %s: %d open in %.1fs", host, len(found), time.time() - started)
    return found


class ModelDiscovery:
    def __init__(self, default_host: str, openai_api_key: Optional[str] = None):
        self.default_host = default_host
        self.openai_api_key = openai_api_key
        self.openai_compat_path = "/v1/chat/completions"
        # Custom ports from env vars, merged into the scan list by discover_models.
        self._extra_ports: set = set()
        self._result: Optional[Dict[str, Any]] = None
        self._result_time = 0.0
        self._lock = threading.Lock()

    def _get_hosts(self) -> List[str]:
        """Other hosts to check on the quick port list: env override,
        Tailscale peers, the configured default host, and hosts from
        provider-specific env vars. Names that don't resolve (placeholders
        such as ``your-llm-host``) are left out."""
        self._extra_ports = set()
        hosts: List[str] = []

        def _append_host(host: str) -> None:
            host = (host or "").strip()
            if host and host not in hosts:
                hosts.append(host)

        for env_name in ("OLLAMA_BASE_URL", "OLLAMA_URL", "LM_STUDIO_URL"):
            raw = os.getenv(env_name, "").strip()
            if not raw:
                continue
            try:
                parsed = urlparse(raw if "://" in raw else "http://" + raw)
                _append_host(parsed.hostname or "")
                if parsed.port:
                    self._extra_ports.add(parsed.port)
            except Exception:
                pass

        _append_host(self.default_host)
        for h in os.getenv("LLM_HOSTS", "").split(","):
            _append_host(h)
        for h in discover_tailscale_hosts():
            _append_host(h)
        return [h for h in hosts if _resolve_ipv4(h) or h == "localhost"]

    def _check_port(self, host: str, port: int, timeout: float = 3) -> Optional[Dict[str, Any]]:
        """Check a single host:port for an OpenAI-compatible model list."""
        base = f"http://{host}:{port}/v1"
        try:
            r = httpx.get(f"{base}/models", timeout=timeout)
            if not r.is_success:
                return None
            data = r.json() or {}
            entries = [m for m in (data.get("data") or []) if isinstance(m, dict)]
            ids = [m.get("id") for m in entries if m.get("id")]
            if not ids:
                return None
            # Another Talos (this one, or Prod beside Dev) also serves
            # /v1/models; its assistants are not model servers.
            if any(str(m.get("owned_by") or "").lower() == "talos" for m in entries):
                return None
            return {
                "host": host,
                "port": port,
                "url": f"http://{host}:{port}{self.openai_compat_path}",
                "models": ids,
                "models_display": [i.lstrip("/") for i in ids],
                "context_lengths": {
                    m["id"]: m.get("max_model_len") or m.get("context_length")
                    for m in entries
                    if m.get("id") and (m.get("max_model_len") or m.get("context_length"))
                },
            }
        except Exception:
            pass
        return None

    def _describe(self, item: Dict[str, Any]) -> Dict[str, Any]:
        """Add the server kind and, per model, whether it chats, takes images
        and which effort levels it has (src/model_capabilities.py)."""
        from src.model_capabilities import (
            detect_server,
            measured_efforts,
            measured_vision,
            probe_chat,
        )
        from src.speech_model import transcribes

        url = item["url"]
        server = detect_server(url)
        item["provider"] = (
            server["kind"] if server["kind"] in ("lmstudio", "ollama", "vllm") else None
        )
        item["server"] = server["kind"]
        item["version"] = server.get("version")

        def one(model: str) -> Dict[str, Any]:
            info: Dict[str, Any] = {
                "id": model,
                "context_length": item.get("context_lengths", {}).get(model),
            }
            chat = probe_chat(url, model)
            info["chat"] = chat
            if chat:
                info["vision"] = measured_vision(url, model)
                efforts = measured_efforts(url, model)
                info["efforts"] = efforts["efforts"]
                info["effort_default"] = efforts["default"]
            elif chat is False:
                info["speech"] = transcribes(f"http://{item['host']}:{item['port']}/v1", model)
            return info

        with ThreadPoolExecutor(max_workers=4) as pool:
            item["model_info"] = list(pool.map(one, item["models"]))
        return item

    def _discover(self) -> Dict[str, Any]:
        own = own_host()
        others = [h for h in self._get_hosts() if not own or _resolve_ipv4(h) != own["scan"]]
        items: List[Dict[str, Any]] = []
        seen = set()

        targets: List[tuple] = []
        if own:
            for port in scan_open_ports(own["scan"]):
                targets.append((own["scan"], port, own["name"]))
        ports = _REMOTE_PORTS + [p for p in sorted(self._extra_ports) if p not in _REMOTE_PORTS]
        targets += [(h, p, h) for h in others for p in ports]
        logger.info(
            "Model discovery: own host %s, %d other hosts, %d targets",
            own and own["scan"],
            len(others),
            len(targets),
        )

        with ThreadPoolExecutor(max_workers=50) as pool:
            futures = {pool.submit(self._check_port, h, p): (h, p, name) for h, p, name in targets}
            for future in as_completed(futures):
                result = future.result()
                if not result:
                    continue
                _, port, name = futures[future]
                # Save the stable name (host.docker.internal), not the gateway IP.
                result["host"] = name
                result["url"] = f"http://{name}:{port}{self.openai_compat_path}"
                result["own_host"] = bool(own) and name == own["name"]
                key = (port, tuple(sorted(result["models"])))
                if key in seen:
                    continue
                seen.add(key)
                items.append(result)

        # Probe through the scanned address: the saved name may not resolve
        # in this process when it is host.docker.internal without a mapping.
        def describe(item: Dict[str, Any]) -> Dict[str, Any]:
            probe_host = own["scan"] if item["own_host"] and own else item["host"]
            probe_url = f"http://{probe_host}:{item['port']}{self.openai_compat_path}"
            described = self._describe({**item, "url": probe_url})
            described["url"] = item["url"]
            return described

        with ThreadPoolExecutor(max_workers=8) as pool:
            items = list(pool.map(describe, items))
        items.sort(key=lambda x: (not x.get("own_host"), x["host"], x["port"]))
        hosts = ([own["name"]] if own else []) + others
        logger.info(f"Discovered {len(items)} model endpoints across {len(hosts)} hosts")
        return {"hosts": hosts, "own_host": own and own["name"], "items": items}

    def discover_models(self, refresh: bool = False) -> Dict[str, Any]:
        """Model servers on this machine (any port, also in other containers)
        and on known other hosts (quick port list). Cached for five minutes."""
        with self._lock:
            if (
                not refresh
                and self._result is not None
                and time.time() - self._result_time < _DISCOVERY_TTL
            ):
                return self._result
            self._result = self._discover()
            self._result_time = time.time()
            return self._result

    def get_providers(self) -> Dict[str, Any]:
        """Get all available providers"""
        discovery = self.discover_models()
        items = discovery["items"]
        providers = [{"provider": "vllm", "hosts": discovery["hosts"], "items": items}]

        if self.openai_api_key:
            openai_models = [
                "gpt-5.2-codex",
                "gpt-4o-mini",
                "gpt-image-1.5",
                "gpt-4o",
                "gpt-5.2",
                "gpt-5.2-pro",
            ]
            providers.append(
                {
                    "provider": "openai",
                    "items": [
                        {
                            "url": "https://api.openai.com/v1/chat/completions",
                            "models": openai_models,
                        }
                    ],
                }
            )

        return {"providers": providers}
