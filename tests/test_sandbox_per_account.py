"""One sandbox container per sandbox account: the manager (sandbox/manager.py)
creates them with fixed settings, the app resolves an account to its own
container and key (src/sandbox_client.py), and refuses calls from their network."""

import asyncio
import base64
import importlib.util
import io
import json
import sys
import zipfile
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parent.parent


def _load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def manager(monkeypatch):
    monkeypatch.setenv("TALOS_SANDBOX_MANAGER_KEY", "secret")
    m = _load("sandbox_manager_under_test", "sandbox/manager.py")
    m._settings.update(
        {
            "image": "talos-sandbox:test",
            "network": "app_sandbox-net",
            "prefix": "app-sbx",
            "memory": 2 * 1024**3,
            "nano_cpus": 2_000_000_000,
            "pids": 512,
            "max": 2,
            "idle": 0,
            "runtime": "",
            "project": "app",
            "network_mode": "per-sandbox",
            "subnet_pool": "10.213.0.0/16",
            "app_service": "talos-app",
        }
    )
    monkeypatch.setattr(m.time, "sleep", lambda s: None)
    return m


class FakeDocker:
    """The parts of the Docker Engine API the manager uses."""

    def __init__(self):
        self.containers = {}
        self.calls = []
        self.image_id = "sha256:new"
        # name -> {"subnet": str, "containers": set}
        self.networks = {"app_default": {"subnet": "10.213.0.0/28", "containers": {"app1"}}}

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.calls.append((request.method, path))
        if request.method == "POST" and path == "/containers/create":
            name = request.url.params["name"]
            self.containers[name] = {
                "config": json.loads(request.content),
                "running": False,
                "image": self.image_id,
            }
            return httpx.Response(201, json={"Id": name})
        if request.method == "GET" and path == "/networks":
            return httpx.Response(
                200,
                json=[
                    {"Name": n, "IPAM": {"Config": [{"Subnet": v["subnet"]}]}}
                    for n, v in self.networks.items()
                ],
            )
        if path == "/networks/create":
            body = json.loads(request.content)
            self.networks[body["Name"]] = {
                "subnet": body["IPAM"]["Config"][0]["Subnet"],
                "containers": set(),
                "internal": body.get("Internal"),
            }
            return httpx.Response(201, json={"Id": body["Name"]})
        if path.startswith("/networks/"):
            parts = path.split("/")
            net = self.networks.get(parts[2])
            if net is None:
                return httpx.Response(404)
            if request.method == "GET":
                return httpx.Response(200, json={"Containers": {c: {} for c in net["containers"]}})
            if parts[-1] == "connect":
                net["containers"].add(json.loads(request.content)["Container"])
                return httpx.Response(200)
            if parts[-1] == "disconnect":
                net["containers"].discard(json.loads(request.content)["Container"])
                return httpx.Response(200)
            if request.method == "DELETE":
                del self.networks[parts[2]]
                return httpx.Response(204)
        if request.method == "GET" and path == "/containers/json":
            filters = json.loads(request.url.params.get("filters", "{}"))
            if any("com.docker.compose.service=" in f for f in filters.get("label", [])):
                return httpx.Response(200, json=[{"Id": "app1"}])
            return httpx.Response(
                200,
                json=[
                    {
                        "Names": [f"/{n}"],
                        "State": "running" if c["running"] else "exited",
                        "Labels": c["config"]["Labels"],
                        "ImageID": c["image"],
                    }
                    for n, c in self.containers.items()
                ],
            )
        parts = path.split("/")
        if len(parts) >= 3 and parts[1] == "containers":
            name = parts[2]
            c = self.containers.get(name)
            if c is None:
                return httpx.Response(404, json={"message": "no such container"})
            if request.method == "GET":
                state = {
                    "Running": c["running"],
                    "Status": "running" if c["running"] else "created",
                }
                if c["running"]:
                    state["Health"] = {"Status": "healthy"}
                return httpx.Response(
                    200, json={"State": state, "Config": c["config"], "Image": c["image"]}
                )
            if request.method == "POST" and parts[-1] == "start":
                c["running"] = True
                return httpx.Response(204)
            if request.method == "DELETE":
                del self.containers[name]
                return httpx.Response(204)
        if request.method == "GET" and path.startswith("/images/"):
            return httpx.Response(200, json={"Id": self.image_id})
        if request.method == "DELETE" and path.startswith("/volumes/"):
            return httpx.Response(204)
        return httpx.Response(404)


@pytest.fixture
def docker(manager, monkeypatch):
    fake = FakeDocker()
    monkeypatch.setattr(
        manager,
        "_docker",
        lambda: httpx.Client(transport=httpx.MockTransport(fake.handler), base_url="http://docker"),
    )
    return fake


def test_names_are_valid_and_unique(manager):
    a = manager.container_name("anna@firma.de", "app-sbx")
    b = manager.container_name("anna.firma.de", "app-sbx")
    assert a != b
    assert a.startswith("app-sbx-anna-firma-de-")
    import re

    assert re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]+", a)


def test_each_account_gets_its_own_daemon_key(manager):
    assert manager.daemon_key("anna") != manager.daemon_key("bernd")
    assert manager.daemon_key("anna") == manager.daemon_key("anna")
    assert "secret" not in manager.daemon_key("anna")


def test_the_container_is_locked_down(manager):
    cfg = manager.create_config("anna", manager.settings())
    host = cfg["HostConfig"]
    assert "no-new-privileges:true" in host["SecurityOpt"]
    assert "NET_RAW" in host["CapDrop"]
    assert host["Memory"] == 2 * 1024**3 and host["PidsLimit"] == 512
    assert "Privileged" not in host and "Binds" not in host
    assert [m["Target"] for m in host["Mounts"]] == ["/home/talos", "/var/lib/talos-sandbox"]
    assert list(cfg["NetworkingConfig"]["EndpointsConfig"]) == [
        manager.container_name("anna", "app-sbx") + "-net"
    ]
    env = dict(e.split("=", 1) for e in cfg["Env"])
    assert env["TALOS_SANDBOX_KEY"] == manager.daemon_key("anna")
    assert "TALOS_SANDBOX_MANAGER_KEY" not in env


def test_each_sandbox_gets_its_own_internal_network_with_the_app_on_it(manager, docker):
    manager.ensure("anna")
    manager.ensure("bernd")
    net_a = manager.container_name("anna", "app-sbx") + "-net"
    net_b = manager.container_name("bernd", "app-sbx") + "-net"
    assert docker.networks[net_a]["internal"] and docker.networks[net_b]["internal"]
    # Different, non-overlapping ranges, none clashing with existing networks.
    import ipaddress

    a = ipaddress.ip_network(docker.networks[net_a]["subnet"])
    b = ipaddress.ip_network(docker.networks[net_b]["subnet"])
    taken = ipaddress.ip_network("10.213.0.0/28")
    assert not a.overlaps(b) and not a.overlaps(taken) and not b.overlaps(taken)
    # The app is on both; the sandboxes are not on each other's.
    assert docker.networks[net_a]["containers"] == {"app1"}
    assert docker.networks[net_b]["containers"] == {"app1"}
    cfg_b = docker.containers[manager.container_name("bernd", "app-sbx")]["config"]
    assert list(cfg_b["NetworkingConfig"]["EndpointsConfig"]) == [net_b]


def test_a_recreated_app_is_connected_again(manager, docker):
    manager.ensure("anna")
    net = manager.container_name("anna", "app-sbx") + "-net"
    docker.networks[net]["containers"].clear()
    manager.ensure("anna")
    assert docker.networks[net]["containers"] == {"app1"}


def test_removing_a_sandbox_removes_its_network(manager, docker):
    manager.ensure("anna")
    net = manager.container_name("anna", "app-sbx") + "-net"
    manager.remove("anna", volumes=True)
    assert net not in docker.networks


def test_info_names_the_whole_pool(manager, docker):
    assert manager.info()["subnets"] == ["10.213.0.0/16"]


def test_ensure_creates_starts_and_reuses(manager, docker):
    first = manager.ensure("anna")
    assert first["url"].startswith("http://app-sbx-anna-") and first["url"].endswith(":7800")
    assert first["key"] == manager.daemon_key("anna")
    creates = [c for c in docker.calls if c == ("POST", "/containers/create")]
    assert len(creates) == 1
    again = manager.ensure("anna")
    assert again == first
    assert len([c for c in docker.calls if c == ("POST", "/containers/create")]) == 1


def test_the_limit_on_running_sandboxes_holds(manager, docker):
    manager.ensure("a")
    manager.ensure("b")
    with pytest.raises(manager.HTTPException) as err:
        manager.ensure("c")
    assert err.value.status_code == 503


def test_a_new_image_replaces_old_containers_and_keeps_files(manager, docker):
    manager.ensure("anna")
    manager.ensure("bernd")
    name_a = manager.container_name("anna", "app-sbx")
    docker.image_id = "sha256:newer"
    # Running on the old image: removed when the manager starts.
    assert sorted(manager.replace_outdated()) == sorted(
        [name_a, manager.container_name("bernd", "app-sbx")]
    )
    assert not any(c[0] == "DELETE" and c[1].startswith("/volumes/") for c in docker.calls)
    # The next use creates it again, on the new image.
    manager.ensure("anna")
    assert docker.containers[name_a]["image"] == "sha256:newer"


def test_a_stopped_outdated_container_is_replaced_on_use(manager, docker):
    manager.ensure("anna")
    name = manager.container_name("anna", "app-sbx")
    docker.containers[name]["running"] = False
    docker.image_id = "sha256:newer"
    manager.ensure("anna")
    assert docker.containers[name]["image"] == "sha256:newer"
    assert docker.containers[name]["running"]


def test_api_needs_the_key(manager, docker):
    from fastapi.testclient import TestClient

    client = TestClient(manager.app)
    assert client.get("/health").status_code == 200
    assert client.post("/sandboxes/anna").status_code == 401
    ok = client.post("/sandboxes/anna", headers={"X-Talos-Sandbox-Manager-Key": "secret"})
    assert ok.status_code == 200 and ok.json()["key"] == manager.daemon_key("anna")
    gone = client.post(
        "/sandboxes/cleanup",
        json={"prefix": "an", "keep": []},
        headers={"X-Talos-Sandbox-Manager-Key": "secret"},
    )
    assert gone.json()["removed"] == ["anna"]
    refused = client.post(
        "/sandboxes/cleanup", json={"prefix": ""}, headers={"X-Talos-Sandbox-Manager-Key": "secret"}
    )
    assert refused.status_code == 400


# ── the app side ─────────────────────────────────────────────────────────────


@pytest.fixture
def client_mod(monkeypatch):
    from src import sandbox_client

    asked = []

    def handler(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        account = request.url.path.rsplit("/", 1)[-1]
        return httpx.Response(
            200, json={"url": f"http://sbx-{account}:7800", "key": f"k-{account}"}
        )

    transport = httpx.MockTransport(handler)
    real_client, real_async = httpx.Client, httpx.AsyncClient

    class Client(real_client):
        def __init__(self, *a, **kw):
            kw["transport"] = transport
            super().__init__(*a, **kw)

    class AsyncClient(real_async):
        def __init__(self, *a, **kw):
            kw["transport"] = transport
            super().__init__(*a, **kw)

    monkeypatch.setattr(sandbox_client.httpx, "Client", Client)
    monkeypatch.setattr(sandbox_client.httpx, "AsyncClient", AsyncClient)
    monkeypatch.setattr(sandbox_client, "MANAGER_URL", "http://manager:7900")
    monkeypatch.setattr(
        sandbox_client, "_MANAGER_HEADERS", {"X-Talos-Sandbox-Manager-Key": "secret"}
    )
    sandbox_client._resolved.clear()
    yield sandbox_client, asked
    sandbox_client._resolved.clear()


def test_an_account_resolves_to_its_own_sandbox_and_key(client_mod):
    sc, asked = client_mod
    base, headers = sc.sandbox_for("anna")
    assert base == "http://sbx-anna:7800"
    assert headers == {"X-Talos-Sandbox-Key": "k-anna", **sc._THEME_HEADERS}
    assert asked[0].headers["X-Talos-Sandbox-Manager-Key"] == "secret"
    sc.sandbox_for("anna")
    assert len(asked) == 1  # cached
    assert asyncio.run(sc.sandbox_for_async("bernd"))[0] == "http://sbx-bernd:7800"


def test_a_project_chat_goes_to_the_projects_sandbox(client_mod, monkeypatch):
    sc, _asked = client_mod
    import src.projects as projects

    monkeypatch.setattr(
        projects, "project_of_session", lambda sid: "p1" if sid == "chat-p" else None
    )
    url, headers = asyncio.run(sc._workspace("anna", "chat-p"))
    ref = projects.workspace_ref("p1")
    assert url.startswith(f"http://sbx-{ref}:7800/users/")
    assert headers == {"X-Talos-Sandbox-Key": f"k-{ref}", **sc._THEME_HEADERS}
    url, _ = asyncio.run(sc._workspace("anna", "chat-1"))
    assert url == "http://sbx-anna:7800/users/anna/workspaces/chat-1"


def test_without_a_manager_everything_stays_on_the_shared_sandbox(monkeypatch):
    from src import sandbox_client

    monkeypatch.setattr(sandbox_client, "MANAGER_URL", "")
    assert sandbox_client.sandbox_for("anna") == (
        sandbox_client.SANDBOX_URL,
        sandbox_client._SANDBOX_HEADERS,
    )


def test_requests_from_the_sandbox_network_are_refused(monkeypatch):
    import ipaddress

    from core import net_trust

    monkeypatch.setattr(net_trust, "_resolve_sandbox_addresses", lambda: frozenset())
    net_trust._sandbox_cache.update({"at": None, "addrs": frozenset()})
    net_trust._subnet_cache.update({"at": None, "nets": ()})
    monkeypatch.setattr(
        net_trust, "_manager_subnets", lambda: (ipaddress.ip_network("172.30.0.0/16"),)
    )
    assert asyncio.run(net_trust.is_sandbox_peer("172.30.4.7"))
    assert not asyncio.run(net_trust.is_sandbox_peer("172.19.0.5"))
    net_trust._subnet_cache.update({"at": None, "nets": ()})


# ── copying between sandboxes keeps what the target has ──────────────────────


@pytest.fixture
def sandboxd(monkeypatch, tmp_path):
    monkeypatch.setenv("TALOS_SANDBOX_STATE", str(tmp_path / "state" / "state.json"))
    module = _load("sandboxd_keep_existing_under_test", "sandbox/sandboxd.py")
    workspace = tmp_path / "ws"
    workspace.mkdir()
    monkeypatch.setattr(module, "_workspace", lambda user, chat: ("acct", workspace))
    monkeypatch.setattr(module, "_unshare_file", lambda name, path: None)
    monkeypatch.setattr(module, "_chown_user_chain", lambda name, ws, path: None)
    monkeypatch.setattr(module.subprocess, "run", lambda *a, **kw: None)
    return module, workspace


def test_unpack_can_leave_existing_files_alone(sandboxd):
    module, workspace = sandboxd
    (workspace / "bericht.md").write_text("from the project", encoding="utf-8")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("bericht.md", "from the chat")
        zf.writestr("daten.csv", "a,b")
    req = module.FileUnpackRequest(
        path=".", zip_b64=base64.b64encode(buf.getvalue()).decode(), keep_existing=True
    )
    assert module.unpack_route("project", "workspace", req)["exit_code"] == 0
    assert (workspace / "bericht.md").read_text(encoding="utf-8") == "from the project"
    assert (workspace / "daten.csv").read_text(encoding="utf-8") == "a,b"


def test_every_sandbox_call_names_the_dashboard_theme():
    from core.branding import get_brand
    from src import sandbox_client

    theme = get_brand().dashboard_theme
    assert sandbox_client._SANDBOX_HEADERS["X-Talos-Dashboard-Theme"] == theme
    assert sandbox_client._remember("x", {"url": "http://sbx:7800"})[1] == {
        "X-Talos-Dashboard-Theme": theme
    }


def test_the_daemon_hands_the_theme_to_workspace_code(monkeypatch):
    from sandbox import sandboxd

    # setenv first, so monkeypatch puts the variable back as it was afterwards.
    monkeypatch.setenv("TALOS_DASHBOARD_THEME", "x")
    monkeypatch.delenv("TALOS_DASHBOARD_THEME")
    sandboxd._note_dashboard_theme("not a theme!")
    assert "TALOS_DASHBOARD_THEME" not in sandboxd._user_env()
    sandboxd._note_dashboard_theme("MACS")
    assert sandboxd._user_env()["TALOS_DASHBOARD_THEME"] == "macs"
    sandboxd._note_dashboard_theme("")  # a caller without the header changes nothing
    assert sandboxd._user_env()["TALOS_DASHBOARD_THEME"] == "macs"
