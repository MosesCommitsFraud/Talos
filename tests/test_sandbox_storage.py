"""Storage per sandbox account: the daemon's quota and storage routes, and the
admin API that names workspaces by their chats and sets limits."""

import hashlib
import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def daemon(monkeypatch, tmp_path):
    monkeypatch.setenv("TALOS_SANDBOX_STATE", str(tmp_path / "state" / "state.json"))
    monkeypatch.setenv("TALOS_SANDBOX_HOME_ROOT", str(tmp_path / "home"))
    spec = importlib.util.spec_from_file_location(
        "sandboxd_storage_under_test", ROOT / "sandbox" / "sandboxd.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module._usage_cache.clear()
    removed = []
    monkeypatch.setattr(module, "_remove_account", lambda name, uids: removed.append(name))
    return module, removed


def _workspace(module, user, chat, files):
    ws = module.workspace_path(user, chat)
    for rel, data in files.items():
        target = ws / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return ws


def test_overview_lists_workspaces_by_chat_hash(daemon):
    module, _ = daemon
    _workspace(module, "anna", "chat-1", {"a.txt": b"x" * 100, "out/b.csv": b"y" * 50})
    _workspace(module, "anna", "chat-2", {"c.txt": b"z" * 10})
    data = module.storage_route("anna")
    assert data["usage_bytes"] == 160
    ids = {w["id"]: w for w in data["workspaces"]}
    chat1 = hashlib.sha256(b"chat-1").hexdigest()[:24]
    assert ids[chat1]["bytes"] == 150 and ids[chat1]["files"] == 2
    files = module.storage_files_route("anna", chat1)["files"]
    assert [f["path"] for f in files] == ["a.txt", "out/b.csv"]


def test_an_unknown_account_is_empty_and_not_created(daemon):
    module, _ = daemon
    assert module.storage_route("nobody")["usage_bytes"] == 0
    assert not module.user_home("nobody").exists()


def test_over_the_quota_new_work_is_refused_and_deleting_helps(daemon):
    module, _ = daemon
    chat = hashlib.sha256(b"chat-1").hexdigest()[:24]
    _workspace(module, "anna", "chat-1", {"big.bin": b"0" * 2000})
    assert module.quota_refusal("anna") == ""
    module.set_quota_route("anna", module.QuotaRequest(bytes=1000))
    msg = module.quota_refusal("anna")
    assert "storage is full" in msg and "Delete files" in msg
    module.storage_delete_route("anna", workspace=chat, path="big.bin")
    assert module.quota_refusal("anna") == ""
    module.set_quota_route("anna", module.QuotaRequest(bytes=0))
    assert module._load_quotas() == {}


def test_delete_is_confined_to_the_workspace(daemon):
    module, _ = daemon
    chat = hashlib.sha256(b"chat-1").hexdigest()[:24]
    _workspace(module, "anna", "chat-1", {"a.txt": b"x"})
    with pytest.raises(module.HTTPException):
        module.storage_delete_route("anna", workspace=chat, path="../../outside")
    with pytest.raises(module.HTTPException):
        module.storage_files_route("anna", "not-a-workspace-id")


def test_clearing_everything_removes_the_account(daemon):
    module, removed = daemon
    _workspace(module, "anna", "chat-1", {"a.txt": b"x"})
    assert module.storage_delete_route("anna")["deleted"] == "account"
    assert removed == [module.linux_user("anna")]


# ── the app side ─────────────────────────────────────────────────────────────


def test_quota_for_an_account_falls_back_to_the_default(monkeypatch):
    import src.settings as settings
    from src import sandbox_client

    values = {"sandbox_quota_default_mb": 100, "sandbox_quota_mb": {"anna": 5}}
    monkeypatch.setattr(settings, "get_setting", lambda key, default=None: values.get(key, default))
    assert sandbox_client.quota_bytes("anna") == 5 * 1024 * 1024
    assert sandbox_client.quota_bytes("bernd") == 100 * 1024 * 1024
    values["sandbox_quota_default_mb"] = 0
    assert sandbox_client.quota_bytes("bernd") == 0


def test_admin_api_names_workspaces_and_sets_limits(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import src.settings as settings
    from routes import sandbox_admin_routes as routes
    from src import sandbox_client

    class Auth:
        def list_users(self):
            return [{"username": "anna", "display_name": "Anna"}]

    class Sess:
        name = "Umsatzanalyse"

    class Sessions:
        def get_sessions_for_user(self, user):
            return {"chat-1": Sess()} if user == "anna" else {}

    stored = {"sandbox_quota_default_mb": 0, "sandbox_quota_mb": {}}
    monkeypatch.setattr(settings, "load_settings", lambda: dict(stored))
    monkeypatch.setattr(settings, "save_settings", lambda s: stored.update(s))
    monkeypatch.setattr(settings, "get_setting", lambda key, default=None: stored.get(key, default))
    monkeypatch.setattr(routes, "require_admin", lambda request: None)
    monkeypatch.setattr(sandbox_client, "push_quota", lambda account: True)

    chat1 = routes.workspace_id("chat-1")

    async def fake_call(self_account, method, path, **kw):  # noqa: ARG001
        raise AssertionError("replaced below")

    import httpx

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/storage"):
            return httpx.Response(
                200,
                json={
                    "usage_bytes": 30,
                    "quota_bytes": 0,
                    "workspaces": [
                        {"id": chat1, "bytes": 20, "files": 1, "modified": 2},
                        {"id": "f" * 24, "bytes": 10, "files": 1, "modified": 1},
                    ],
                },
            )
        return httpx.Response(404, json={"detail": "nope"})

    real = httpx.AsyncClient

    class AsyncClient(real):
        def __init__(self, *a, **kw):
            kw["transport"] = httpx.MockTransport(handler)
            super().__init__(*a, **kw)

    monkeypatch.setattr(routes.httpx, "AsyncClient", AsyncClient)

    async def fake_for(account):
        return "http://sbx:7800", {}

    monkeypatch.setattr(sandbox_client, "sandbox_for_async", fake_for)
    monkeypatch.setattr(sandbox_client, "MANAGER_URL", "")
    monkeypatch.setattr(routes, "_accounts", None, raising=False)

    app = FastAPI()
    app.include_router(routes.setup_sandbox_admin_routes(Auth(), Sessions()))
    client = TestClient(app)

    data = client.get("/api/admin/sandboxes/anna/storage").json()
    names = {w["id"]: (w["name"], w["orphaned"]) for w in data["workspaces"]}
    assert names[chat1] == ("Umsatzanalyse", False)
    assert names["f" * 24] == ("", True)

    assert client.put("/api/admin/sandboxes/anna/quota", json={"mb": 512}).json()["mb"] == 512
    assert stored["sandbox_quota_mb"] == {"anna": 512}
    client.put("/api/admin/sandboxes/anna/quota", json={"mb": None})
    assert stored["sandbox_quota_mb"] == {}
    client.put("/api/admin/sandboxes/settings", json={"default_mb": 2048})
    assert stored["sandbox_quota_default_mb"] == 2048
    assert client.get("/api/admin/sandboxes/nobody/storage").status_code == 404
    assert json.dumps(stored)  # stays serialisable
