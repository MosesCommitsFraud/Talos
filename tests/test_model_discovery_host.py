"""Finding model servers on our own host without configuration
(src/model_discovery.py)."""

import socket

import httpx
import pytest

from src import model_discovery as md

ROUTE_TABLE = (
    "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
    "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
    "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"
)


def test_default_gateway_from_route_table():
    assert md.parse_default_gateway(ROUTE_TABLE) == "172.18.0.1"
    assert md.parse_default_gateway("Iface\tDestination\tGateway\n") is None
    assert md.parse_default_gateway("") is None


def test_own_host_prefers_host_docker_internal(monkeypatch, tmp_path):
    monkeypatch.setattr(md, "in_container", lambda: True)
    monkeypatch.setattr(md, "_resolve_ipv4", lambda h: "172.18.0.1")
    real_open = open

    def fake_open(path, *a, **kw):
        if path == "/proc/net/route":
            p = tmp_path / "route"
            p.write_text(ROUTE_TABLE)
            return real_open(p, *a, **kw)
        return real_open(path, *a, **kw)

    monkeypatch.setattr("builtins.open", fake_open)
    assert md.own_host() == {"scan": "172.18.0.1", "name": "host.docker.internal"}

    # Without the compose mapping the gateway address is saved as is.
    monkeypatch.setattr(md, "_resolve_ipv4", lambda h: None)
    assert md.own_host() == {"scan": "172.18.0.1", "name": "172.18.0.1"}


def test_own_host_outside_a_container(monkeypatch):
    monkeypatch.setattr(md, "in_container", lambda: False)
    assert md.own_host() == {"scan": "127.0.0.1", "name": "localhost"}


def test_port_scan_finds_a_listening_port():
    with socket.socket() as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        port = srv.getsockname()[1]
        found = md.scan_open_ports("127.0.0.1", [port, port + 1], concurrency=4, timeout=0.5)
    assert port in found


def _response(status, body):
    return httpx.Response(status, json=body, request=httpx.Request("GET", "http://x"))


def test_check_port_skips_talos_and_empty_lists(monkeypatch):
    d = md.ModelDiscovery("")
    replies = {
        8000: (200, {"data": [{"id": "qwen4", "owned_by": "vllm", "max_model_len": 262144}]}),
        7000: (200, {"data": [{"id": "assistant", "owned_by": "talos"}]}),
        8001: (200, {"data": []}),
        22: (404, {}),
    }
    monkeypatch.setattr(
        md.httpx, "get", lambda url, timeout=None: _response(*replies[httpx.URL(url).port])
    )
    hit = d._check_port("10.0.0.5", 8000)
    assert hit["models"] == ["qwen4"]
    assert hit["context_lengths"] == {"qwen4": 262144}
    assert d._check_port("10.0.0.5", 7000) is None
    assert d._check_port("10.0.0.5", 8001) is None


def test_placeholder_hosts_are_not_scanned(monkeypatch):
    monkeypatch.setenv("LLM_HOSTS", "your-llm-host,gpu-box")
    monkeypatch.setattr(md, "discover_tailscale_hosts", lambda: [])
    monkeypatch.setattr(md, "_resolve_ipv4", lambda h: "10.0.0.7" if h == "gpu-box" else None)
    assert md.ModelDiscovery("")._get_hosts() == ["gpu-box"]


def test_discovery_scans_own_host_fully_and_saves_the_stable_name(monkeypatch):
    monkeypatch.setattr(
        md, "own_host", lambda: {"scan": "172.18.0.1", "name": "host.docker.internal"}
    )
    monkeypatch.setattr(md, "discover_tailscale_hosts", lambda: [])
    monkeypatch.delenv("LLM_HOSTS", raising=False)
    scanned = []

    def fake_scan(host, ports=None, **kw):
        scanned.append(host)
        return [8000, 8005]

    monkeypatch.setattr(md, "scan_open_ports", fake_scan)
    d = md.ModelDiscovery("")

    def check(host, port, timeout=3):
        return {
            "host": host,
            "port": port,
            "url": f"http://{host}:{port}/v1/chat/completions",
            "models": [f"m{port}"],
            "models_display": [f"m{port}"],
            "context_lengths": {},
        }

    described = []

    def describe(item):
        described.append(item["url"])
        return {**item, "server": "vllm", "model_info": []}

    monkeypatch.setattr(d, "_check_port", check)
    monkeypatch.setattr(d, "_describe", describe)
    result = d.discover_models(refresh=True)
    assert scanned == ["172.18.0.1"]
    assert result["own_host"] == "host.docker.internal"
    assert [i["url"] for i in result["items"]] == [
        "http://host.docker.internal:8000/v1/chat/completions",
        "http://host.docker.internal:8005/v1/chat/completions",
    ]
    assert all(i["own_host"] for i in result["items"])
    # Probes go to the scanned address, which resolves in this process.
    assert sorted(described) == [
        "http://172.18.0.1:8000/v1/chat/completions",
        "http://172.18.0.1:8005/v1/chat/completions",
    ]
    # Cached: a second call does not scan again.
    d.discover_models()
    assert scanned == ["172.18.0.1"]


@pytest.mark.parametrize("value", ["", None])
def test_no_default_host_is_fine(monkeypatch, value):
    monkeypatch.setattr(md, "discover_tailscale_hosts", lambda: [])
    monkeypatch.delenv("LLM_HOSTS", raising=False)
    assert md.ModelDiscovery(value)._get_hosts() == []
