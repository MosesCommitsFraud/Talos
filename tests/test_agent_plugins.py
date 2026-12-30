"""Agent plugins: what is accepted from a repository (src/agent_plugins.py), what
the runner starts (sandbox/plugin_runner.py), and who may use the page."""

import importlib.util
import json
import socket
import struct
import sys
import threading
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from src import agent_plugins as plugins

ROOT = Path(__file__).resolve().parent.parent
IMAGE = "ghcr.io/example/gateway:0.1.0"
RUN = [
    *("run", "-i", "--rm", "-v", "gateway:/data", "-e", "AI_BASE_URL", "-e", "AI_MODEL"),
    *("-e", "AI_API_KEY", "-e", "MODE=quiet", IMAGE, "mcp"),
]


# ── Reading a repository ────────────────────────────────────────────────────


def _repository(root: Path, args=RUN, path="./plugins/gateway", **server) -> Path:
    folder = root / "plugins" / "gateway"
    folder.mkdir(parents=True)
    (root / ".agents/plugins").mkdir(parents=True)
    source = {"source": "local", "path": path}
    (root / plugins.CATALOG).write_text(
        json.dumps({"name": "x", "plugins": [{"name": "gateway", "source": source}]})
    )
    (folder / "plugin.json").write_text(
        json.dumps({"name": "gateway", "displayName": "Gateway", "version": "0.1.0"})
    )
    mcp = {"type": "stdio", "command": "docker", "args": args, **server}
    (folder / "mcp.json").write_text(json.dumps({"mcpServers": {"gateway": mcp}}))
    return root


def test_reads_a_docker_plugin_from_the_catalog(tmp_path):
    (plugin,) = plugins.read_repository(_repository(tmp_path, env={"AI_MODEL": "small"}))
    assert (plugin["name"], plugin["title"], plugin["version"]) == ("gateway", "Gateway", "0.1.0")
    assert plugin["server"] == {
        "image": IMAGE,
        "args": ["mcp"],
        "volumes": [{"name": "gateway", "path": "/data", "read_only": False}],
        "variables": {"AI_BASE_URL": "", "AI_MODEL": "small", "AI_API_KEY": "", "MODE": "quiet"},
    }


def test_a_catalog_can_not_point_outside_the_repository(tmp_path):
    assert plugins.read_repository(_repository(tmp_path, path="../elsewhere")) == []


@pytest.mark.parametrize(
    "extra",
    [
        ["--privileged"],
        ["--network", "host"],
        ["--network=host"],
        ["-p", "80:80"],
        ["-v", "/etc:/etc"],
        ["-v", "/var/run/docker.sock:/var/run/docker.sock"],
        ["-v", "./data:/data"],
        ["--mount=type=bind,src=/,dst=/host"],
        ["--cap-add", "SYS_ADMIN"],
        ["-e", "A=${PLUGIN_ROOT}/x"],
        ["-it"],
    ],
)
def test_refuses_what_reaches_beyond_the_container(extra):
    with pytest.raises(plugins.PluginError):
        plugins.parse_docker_run(["run", *extra, IMAGE], {})


def test_an_unusable_plugin_is_listed_with_its_problem(tmp_path):
    (plugin,) = plugins.read_repository(_repository(tmp_path, command="npx"))
    assert "docker run" in plugin["problem"]


# ── Installing and settings ─────────────────────────────────────────────────


@pytest.fixture
def installed(tmp_path, monkeypatch):
    """A Talos with one plugin installed; ``sent`` collects what the runner was asked."""
    sent = []
    repo = _repository(tmp_path / "repo")
    monkeypatch.setattr(plugins, "_path", lambda: tmp_path / "agent_plugins.json")
    monkeypatch.setattr(plugins, "encrypt", lambda v: "enc:" + v[::-1])
    monkeypatch.setattr(plugins, "decrypt", lambda v: v[4:][::-1])
    monkeypatch.setattr(plugins, "RUNNER_URL", "http://runner")
    monkeypatch.setattr(
        plugins,
        "model_servers",
        lambda: [{"id": "m1", "name": "Local", "url": "http://llm:8000/v1", "key": "k-secret"}],
    )
    monkeypatch.setattr(
        plugins,
        "fetch",
        lambda url, branch="": {
            "url": url,
            "branch": branch,
            "commit": "c" * 40,
            "plugins": plugins.read_repository(repo),
        },
    )

    def runner(method, path, body=None, timeout=0):
        sent.append((method, path, body))
        return {"plugins": [{"name": "gateway", "state": "running", "log": ""}]}

    monkeypatch.setattr(plugins, "_runner", runner)
    plugins.install("https://git.example/x", "main", "gateway")
    return sent


def test_install_starts_the_container_with_the_presets(installed):
    method, path, spec = installed[-1]
    assert (method, path) == ("PUT", "/plugins/gateway")
    assert spec["env"] == {"MODE": "quiet"}
    assert spec["image"] == IMAGE


def test_model_server_and_own_values(installed):
    plugins.configure("gateway", {"AI_MODEL": "big"}, "m1")
    assert installed[-1][2]["env"] == {
        "MODE": "quiet",
        "AI_BASE_URL": "http://llm:8000/v1",
        "AI_API_KEY": "k-secret",
        "AI_MODEL": "big",
    }
    # what was entered by hand wins; emptied, it is the model server's again
    plugins.configure("gateway", {"AI_API_KEY": "mine"}, None)
    assert installed[-1][2]["env"]["AI_API_KEY"] == "mine"
    plugins.configure("gateway", {"AI_API_KEY": ""}, None)
    assert installed[-1][2]["env"]["AI_API_KEY"] == "k-secret"


def test_the_speech_model_of_talos_comes_along(installed, monkeypatch):
    from src import rag_config

    config = {}
    monkeypatch.setattr(rag_config, "global_config", lambda: config)
    monkeypatch.setenv("VIDEO_ASR_URL", "http://asr:8003/v1/audio/transcriptions")
    monkeypatch.delenv("VIDEO_ASR_MODEL", raising=False)

    def sent():
        plugins.start("gateway")
        return {k: v for k, v in installed[-1][2]["env"].items() if k.startswith("DICTATION")}

    # only plugins that ask for it get it
    assert sent() == {}
    saved = plugins.load()
    saved["gateway"]["server"]["variables"].update(
        {"DICTATION_BASE_URL": "", "DICTATION_MODEL": ""}
    )
    del saved["gateway"]["speech"]  # installed before there was this setting
    plugins._save(saved)
    # no model: the plugin asks the server, unless a name is set by hand
    assert sent() == {"DICTATION_BASE_URL": "http://asr:8003/v1"}
    config["video_asr_model"] = "speech"
    assert sent() == {"DICTATION_BASE_URL": "http://asr:8003/v1", "DICTATION_MODEL": "speech"}
    assert plugins.overview()["speech_server"] is True
    # the RAG settings win over the environment, as everywhere else
    config["video_asr_url"] = "http://other:1/v1/audio/transcriptions/"
    assert sent()["DICTATION_BASE_URL"] == "http://other:1/v1"
    # an own address does not get the name of Talos' model
    plugins.configure("gateway", {"DICTATION_BASE_URL": "http://mine/v1"}, None)
    assert sent() == {"DICTATION_BASE_URL": "http://mine/v1"}
    plugins.configure("gateway", {"DICTATION_BASE_URL": ""}, None, False)
    assert sent() == {}
    plugins.configure("gateway", {}, None, True)
    # services/video_asr speaks another way
    config["video_asr_url"] = "http://asr:8004/transcribe"
    assert sent() == {} and plugins.overview()["speech_server"] is False


def test_secrets_stay_on_the_server(installed, tmp_path):
    plugins.configure("gateway", {"AI_API_KEY": "mine-123"}, "m1")
    shown = json.dumps(plugins.overview())
    assert "mine-123" not in shown and "k-secret" not in shown
    assert "mine-123" not in (tmp_path / "agent_plugins.json").read_text()
    (plugin,) = plugins.overview()["plugins"]
    assert next(v for v in plugin["variables"] if v["name"] == "AI_API_KEY")["set"]


def test_update_keeps_settings_and_another_repository_can_not_take_over(installed):
    plugins.configure("gateway", {"AI_MODEL": "big"}, "m1")
    plugins.update("gateway")
    assert installed[-1][2]["env"]["AI_MODEL"] == "big"
    with pytest.raises(plugins.PluginError, match="already installed"):
        plugins.install("https://git.example/other", "", "gateway")


def test_a_newer_version_is_found(installed, monkeypatch):
    assert plugins.newer("gateway") == {"version": ""}
    fetch = plugins.fetch

    def later(url, branch=""):
        found = fetch(url, branch)
        for p in found["plugins"]:
            p["version"], p["server"]["image"] = "0.2.0", IMAGE.replace("0.1.0", "0.2.0")
        return found

    monkeypatch.setattr(plugins, "fetch", later)
    before = len(installed)
    assert plugins.newer("gateway") == {"version": "0.2.0"}
    assert len(installed) == before, "looking changes nothing"
    plugins.update("gateway")
    assert plugins.newer("gateway") == {"version": ""}
    monkeypatch.setattr(plugins, "fetch", lambda *a: {**fetch(*a), "plugins": []})
    with pytest.raises(plugins.PluginError, match="any more"):
        plugins.newer("gateway")


def test_a_plugin_can_bring_a_page(installed, monkeypatch):
    uri, mime = "ui://gateway/admin", [plugins.PAGE_TYPE]
    asked = []

    def runner(method, path, body=None, timeout=0):
        asked.append((body["method"], body["params"]))
        if body["method"] == "tools/list":
            meta = {"ui": {"resourceUri": uri}}
            return {
                "result": {
                    "tools": [{"name": "status", "_meta": None}, {"name": "x", "_meta": meta}]
                }
            }
        if body["method"] == "resources/read":
            return {"result": {"contents": [{"uri": uri, "mimeType": mime[0], "text": "<p>Hi"}]}}
        return {
            "result": {"content": [{"type": "text", "text": "ok"}], "structuredContent": {"n": 1}}
        }

    monkeypatch.setattr(plugins, "_runner", runner)
    assert [t["page"] for t in plugins.tools("gateway")] == [False, True]
    assert plugins.page("gateway") == "<p>Hi"
    assert asked[-1] == ("resources/read", {"uri": uri})
    assert plugins.call("gateway", "x", {})["data"] == {"n": 1}
    mime[0] = "text/html"
    with pytest.raises(plugins.PluginError, match="can not be shown"):
        plugins.page("gateway")
    uri = "https://elsewhere.example/"
    with pytest.raises(plugins.PluginError, match="no page"):
        plugins.page("gateway")


def test_unknown_variables_and_vanished_model_servers_are_named(installed, monkeypatch):
    with pytest.raises(plugins.PluginError, match="no variable"):
        plugins.configure("gateway", {"LD_PRELOAD": "x"}, None)
    with pytest.raises(plugins.PluginError, match="no longer exists"):
        plugins.configure("gateway", {}, "gone")
    assert plugins.load()["gateway"]["endpoint"] == ""


def test_only_the_primary_admin_gets_in(monkeypatch):
    from routes import plugin_routes

    class Auth:
        def get_username_for_token(self, token):
            return token

        def is_main_admin(self, user):
            return user == "root"

    app = FastAPI()
    app.state.auth_manager = Auth()
    app.include_router(plugin_routes.router)
    monkeypatch.setattr(plugins, "overview", lambda: {"plugins": []})
    monkeypatch.setattr(plugins, "call", lambda *a: {"content": [], "error": False})
    paths = {(m, r.path) for r in plugin_routes.router.routes for m in r.methods}
    for method, path in paths:
        url = path.replace("{name}", "gateway").replace("{tool}", "create_invitation")
        for user in ("", "other-admin"):
            c = TestClient(app, cookies={"talos_session": user})
            assert c.request(method, url, json={}).status_code == 403, (method, path)
    c = TestClient(app, cookies={"talos_session": "root"})
    r = c.post("/api/admin/plugins/gateway/tools/create_invitation", json={})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"


def test_the_page_of_a_plugin_is_locked_in(monkeypatch):
    """Foreign HTML from Talos' own address: without this policy it would run as Talos."""
    from core.middleware import SecurityHeadersMiddleware
    from routes import plugin_routes

    app = FastAPI()
    app.add_middleware(SecurityHeadersMiddleware)
    app.include_router(plugin_routes.router)
    app.dependency_overrides[plugin_routes.admin] = lambda: "root"
    monkeypatch.setattr(plugins, "page", lambda name: "<script>1</script>")
    r = TestClient(app).get("/api/admin/plugins/gateway/page")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html")
    policy = [p.strip() for p in r.headers["content-security-policy"].split(";")]
    assert "sandbox allow-scripts" in policy and "default-src 'none'" in policy
    assert "frame-ancestors 'self'" in policy and "x-frame-options" not in r.headers
    # an error under the same address is not a page
    monkeypatch.setattr(plugins, "tools", lambda name: [])
    r = TestClient(app).get("/api/admin/plugins/gateway/tools")
    assert r.headers["x-frame-options"] == "DENY"


# ── The runner ──────────────────────────────────────────────────────────────


@pytest.fixture
def runner(monkeypatch):
    monkeypatch.setenv("TALOS_PLUGIN_RUNNER_KEY", "secret")
    spec = importlib.util.spec_from_file_location(
        "plugin_runner_under_test", ROOT / "sandbox/plugin_runner.py"
    )
    m = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = m
    spec.loader.exec_module(m)
    m._settings.update(
        {
            "prefix": "app-plugin",
            "images": ["ghcr.io/example/"],
            "memory": 512 * 1024**2,
            "nano_cpus": 10**9,
            "pids": 256,
        }
    )
    monkeypatch.setattr(m.time, "sleep", lambda s: None)
    return m


SPEC = {
    "image": IMAGE,
    "args": ["mcp"],
    "env": {"AI_MODEL": "m"},
    "volumes": [{"name": "gateway", "path": "/data"}],
}


class FakeDocker:
    def __init__(self, image=True, pull=b'{"status":"done"}\n'):
        self.image, self.pull = image, pull
        self.containers, self.networks, self.calls = {}, {}, []

    def __call__(self, request):
        path, method = request.url.path, request.method
        self.calls.append((method, path))
        body = json.loads(request.content) if request.content else {}
        if path.startswith("/images/") and path.endswith("/json"):
            return httpx.Response(200 if self.image else 404, json={})
        if path == "/images/create":
            return httpx.Response(200, content=self.pull)
        if path == "/networks/create":
            self.networks[body["Name"]] = body
            return httpx.Response(201, json={})
        if path.startswith("/networks/"):
            return httpx.Response(200 if path.split("/")[2] in self.networks else 404, json={})
        if path == "/containers/create":
            name = request.url.params["name"]
            self.containers[name] = body
            return httpx.Response(201, json={"Id": name})
        name = path.split("/")[2]
        if name not in self.containers:
            return httpx.Response(404, json={"message": "no such container"})
        if method == "DELETE":
            del self.containers[name]
            return httpx.Response(204)
        if path.endswith("/json"):
            state = {"Status": "running", "Running": True}
            return httpx.Response(
                200, json={"Id": name, "Config": self.containers[name], "State": state}
            )
        return httpx.Response(204)


def _use(runner, monkeypatch, docker):
    monkeypatch.setattr(
        runner,
        "_docker",
        lambda timeout=0: httpx.Client(
            transport=httpx.MockTransport(docker), base_url="http://docker"
        ),
    )
    return docker


def test_container_is_confined_and_keeps_running(runner, monkeypatch):
    docker = _use(runner, monkeypatch, FakeDocker())
    runner.apply("gateway", runner.Spec(**SPEC))
    config = docker.containers["app-plugin-gateway"]
    host = config["HostConfig"]
    assert config["OpenStdin"] and not config["StdinOnce"] and not config["Tty"]
    assert host["CapDrop"] == ["ALL"] and host["ReadonlyRootfs"]
    assert host["RestartPolicy"] == {"Name": "unless-stopped"}
    assert not {"Binds", "Privileged", "PortBindings"} & set(host)
    assert [(m["Type"], m["Source"]) for m in host["Mounts"]] == [
        ("volume", "app-plugin-gateway-gateway")
    ]
    net = docker.networks[host["NetworkMode"]]
    assert net["Options"]["com.docker.network.bridge.enable_icc"] == "false"


@pytest.mark.parametrize(
    "change",
    [
        {"image": "docker.io/other/thing:1"},
        {"image": "ghcr.io/example/gateway"},
        {"image": "ghcr.io/example/../other/x:1"},
        {"volumes": [{"name": "/etc", "path": "/data"}]},
        {"volumes": [{"name": "x", "path": "/"}]},
        {"env": {"A=B": "x"}},
    ],
)
def test_runner_checks_for_itself(runner, monkeypatch, change):
    docker = _use(runner, monkeypatch, FakeDocker())
    with pytest.raises(HTTPException):
        runner.apply("gateway", runner.Spec(**{**SPEC, **change}))
    assert docker.calls == []


def test_a_failed_download_leaves_the_running_container_alone(runner, monkeypatch):
    docker = _use(runner, monkeypatch, FakeDocker())
    runner.apply("gateway", runner.Spec(**SPEC))
    docker.image, docker.pull = False, b'{"status":"x"}\n{"error":"denied"}\n'
    with pytest.raises(HTTPException) as e:
        runner.apply("gateway", runner.Spec(**{**SPEC, "image": "ghcr.io/example/gateway:0.2.0"}))
    assert "denied" in e.value.detail
    assert docker.containers["app-plugin-gateway"]["Image"] == IMAGE


def test_runner_needs_the_key(runner, monkeypatch):
    _use(runner, monkeypatch, FakeDocker())
    client = TestClient(runner.app)
    assert client.get("/health").status_code == 200
    assert client.post("/plugins/gateway/stop").status_code == 401
    headers = {"X-Talos-Plugin-Runner-Key": "secret"}
    assert client.post("/plugins/gateway/stop", headers=headers).status_code == 200


def _frame(data: bytes, stream=1) -> bytes:
    return struct.pack(">BxxxI", stream, len(data)) + data


def _serve(sock, answer):
    """Docker's side of an attached container, with an MCP server behind it."""
    data = b""
    while b"\r\n\r\n" not in data:
        data += sock.recv(4096)
    data = data.split(b"\r\n\r\n", 1)[1]
    # The end of an earlier call's answer arrives first, then a late answer.
    noise = _frame(b'half a line"}\n{"jsonrpc":"2.0","id":"old","result":{}}\n')
    sock.sendall(b"HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\n\r\n" + noise)
    while True:
        while b"\n" not in data:
            part = sock.recv(4096)
            if not part:
                return
            data += part
        line, data = data.split(b"\n", 1)
        msg = json.loads(line)
        if "id" not in msg:
            continue
        reply = {"jsonrpc": "2.0", "id": msg["id"], **answer(msg)}
        out = json.dumps(reply).encode() + b"\n"
        # Docker cuts the stream where it likes: across frames, and frames across packets.
        frames = _frame(out[:7]) + _frame(out[7:])
        sock.sendall(frames[:11])
        sock.sendall(frames[11:])


def _attached(runner, monkeypatch, answer):
    docker = _use(runner, monkeypatch, FakeDocker())
    docker.containers["app-plugin-gateway"] = {"Labels": {}}
    ours, theirs = socket.socketpair()
    monkeypatch.setattr(runner, "_dial", lambda: ours)
    threading.Thread(target=_serve, args=(theirs, answer), daemon=True).start()


def test_rpc_speaks_mcp_over_the_attached_container(runner, monkeypatch):
    seen = []

    def answer(msg):
        seen.append(msg["method"])
        return {"result": {"content": [{"type": "text", "text": "Grüße"}]}}

    _attached(runner, monkeypatch, answer)
    result = runner.rpc("gateway", "tools/call", {"name": "gateway_status"}, timeout=5)
    assert result["content"][0]["text"] == "Grüße"
    assert seen == ["initialize", "tools/call"]


def test_rpc_reports_refusals(runner, monkeypatch):
    _attached(runner, monkeypatch, lambda msg: {"error": {"code": -1, "message": "no such tool"}})
    with pytest.raises(HTTPException) as e:
        runner.rpc("gateway", "tools/list", {}, timeout=5)
    assert "no such tool" in e.value.detail


def test_rpc_gives_up_in_time(runner, monkeypatch):
    docker = _use(runner, monkeypatch, FakeDocker())
    docker.containers["app-plugin-gateway"] = {"Labels": {}}
    ours, theirs = socket.socketpair()
    monkeypatch.setattr(runner, "_dial", lambda: ours)
    with pytest.raises(HTTPException) as e:
        runner.rpc("gateway", "tools/list", {}, timeout=0.2)
    assert e.value.status_code == 504
    theirs.close()


def test_plugins_restart_with_talos_unless_stopped(installed, monkeypatch):
    applied = []
    states = {"plugins": [{"name": "gateway", "state": "running"}]}
    monkeypatch.setattr(plugins, "_runner", lambda *a, **k: states)
    monkeypatch.setattr(plugins, "_apply", lambda plugin: applied.append(plugin["name"]))
    plugins.restart_all()
    assert applied == ["gateway"]
    states["plugins"][0]["state"] = "exited"
    plugins.restart_all()
    assert applied == ["gateway"]
    states["plugins"] = []  # the container got lost
    plugins.restart_all()
    assert applied == ["gateway", "gateway"]


def test_talos_starts_without_the_runner(installed, monkeypatch):
    def down(*a, **k):
        raise plugins.PluginError("down")

    monkeypatch.setattr(plugins, "_runner", down)
    plugins.restart_all(wait=0)
