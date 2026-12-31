"""Exercise the browser endpoints against a loopback SSH server, never the host shell."""

import asyncssh
import pytest
from fastapi import FastAPI, WebSocketDisconnect
from fastapi.testclient import TestClient

from core.auth import AuthManager
from routes import device_routes as device

BASE = "/api/admin/device"
ORIGIN = "https://talos.example"


@pytest.fixture
def client(tmp_path, monkeypatch):
    root = tmp_path / "share"
    root.mkdir()
    host = asyncssh.generate_private_key("ssh-ed25519")
    key = asyncssh.generate_private_key("ssh-ed25519")
    key.write_private_key(tmp_path / "key")

    (tmp_path / "admin-key").write_bytes(key.export_private_key(passphrase="talos-test", rounds=64))

    class Server(asyncssh.SSHServer):
        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, offered):
            return username in ("files", "operator") and offered == key.convert_to_public()

    async def echo(process):
        while True:
            try:
                process.stdout.write(await process.stdin.read(4))
                break
            except asyncssh.TerminalSizeChanged:
                continue
        process.exit(0)

    async def listen():
        return await asyncssh.listen(
            "127.0.0.1",
            0,
            server_factory=Server,
            server_host_keys=[host],
            process_factory=echo,
            encoding=None,
            sftp_factory=lambda chan: asyncssh.SFTPServer(chan, chroot=str(root)),
        )

    app = FastAPI()
    app.include_router(device.router)
    auth = app.state.auth_manager = AuthManager(str(tmp_path / "auth.json"))
    assert auth.setup("owner", "talos-test")
    assert auth.create_user("secondary", "other-admin", is_admin=True)
    with TestClient(app, headers={"origin": ORIGIN}) as browser:
        server = browser.portal.call(listen)
        port = server.get_port()
        (tmp_path / "hosts").write_bytes(f"[127.0.0.1]:{port} ".encode() + host.export_public_key())
        for name, value in dict(
            DEVICE_HOST="127.0.0.1",
            DEVICE_PORT=str(port),
            DEVICE_ORIGIN=ORIGIN,
            DEVICE_KNOWN_HOSTS=str(tmp_path / "hosts"),
            DEVICE_FILE_KEY=str(tmp_path / "key"),
            DEVICE_FILE_USER="files",
            DEVICE_SHELL_USER="operator",
            DEVICE_ADMIN_KEY=str(tmp_path / "admin-key"),
            TALOS_ADMIN_USER="owner",
            AUTH_ENABLED="true",
            TALOS_SESSION_COOKIE="session",
        ).items():
            monkeypatch.setenv(name, value)
        app.state.owner = auth.create_session("owner", "talos-test")
        browser.cookies.set("session", app.state.owner)
        try:
            yield browser
        finally:
            browser.portal.call(server.close)
            browser.portal.call(server.wait_closed)


def test_permissions(client, monkeypatch):
    client.cookies.clear()
    assert client.get(BASE + "/files").status_code == 403
    client.cookies.set("session", "member")
    assert client.get(BASE + "/status").status_code == 403
    client.cookies.set(
        "session", client.app.state.auth_manager.create_session("secondary", "other-admin")
    )
    auth = client.app.state.auth_manager
    assert auth.status(client.app.state.owner)["is_main_admin"]
    assert not auth.status(client.cookies["session"])["is_main_admin"]
    assert client.get(BASE + "/status").status_code == 403
    assert client.get(BASE + "/files").status_code == 403
    assert client.put(BASE + "/files?path=/new", content=b"x").status_code == 403
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(BASE + "/sftp"):
        pass
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(BASE + "/terminal"):
        pass
    client.cookies.set("session", client.app.state.owner)
    client.headers["origin"] = "https://elsewhere.example"
    assert client.delete(BASE + "/files?path=/x").status_code == 403
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(BASE + "/terminal"):
        pass
    monkeypatch.setenv("AUTH_ENABLED", "false")
    assert client.get(BASE + "/status").status_code == 403


def test_transfer(client, tmp_path):
    folder = tmp_path / "share" / "data"
    folder.mkdir()
    url = BASE + "/files?path=/data/test.bin"
    payload = bytes(range(256)) * 1200
    assert client.put(url, content=payload).status_code == 200
    assert client.put(url, content=b"replacement").status_code == 409
    assert client.get(BASE + "/download?path=/data/test.bin").content == payload
    listing = client.get(BASE + "/files?path=/data").json()
    assert [entry["name"] for entry in listing["entries"]] == ["test.bin"]
    assert client.delete(BASE + "/files?path=/data").status_code == 409
    for path in ("/", "/../file", "relative", "/data/./test.bin", "//data"):
        assert client.delete(BASE + "/files", params={"path": path}).status_code == 400
    assert client.delete(url).status_code == 200
    assert client.delete(BASE + "/files?path=/data").status_code == 200
    assert not folder.exists()


def test_revocation(client):
    with client.websocket_connect(BASE + "/terminal") as ws:
        assert ws.receive_text() == "ready"
        client.app.state.auth_manager.revoke_token(client.app.state.owner)
        assert client.app.state.auth_manager.device_key(client.app.state.owner) is None
        ws.send_json({"data": "ping"})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_bytes()


def test_key_unavailable_after_reset(client):
    auth = client.app.state.auth_manager
    assert auth.admin_set_password("owner", "reset-password")
    token = auth.create_session("owner", "reset-password")
    assert token and auth.device_key(token) is None
    client.cookies.set("session", token)
    assert not client.get(BASE + "/status").json()["ready"]
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(BASE + "/terminal"):
        pass


def test_device_refuses_key(client, monkeypatch):
    monkeypatch.setenv("DEVICE_SHELL_USER", "stranger")
    for path in ("/sftp", "/terminal"):
        with client.websocket_connect(BASE + path) as ws:
            with pytest.raises(WebSocketDisconnect) as closed:
                ws.receive_text()
        assert closed.value.reason == "refused"


def test_terminal(client):
    assert client.get(BASE + "/status").json()["ready"]
    with client.websocket_connect(BASE + "/terminal") as ws:
        assert ws.receive_text() == "ready"
        ws.send_json({"cols": 90, "rows": 24})
        ws.send_json({"data": "ping"})
        assert ws.receive_bytes() == b"ping"


def test_personal_files(client, monkeypatch, tmp_path):
    monkeypatch.setenv("DEVICE_ADMIN_KEY", str(tmp_path / "admin-key"))
    monkeypatch.delenv("DEVICE_FILE_USER")
    assert client.get(BASE + "/files").status_code == 503
    with client.websocket_connect(BASE + "/sftp") as ws:
        session = ws.receive_json()
        headers = {"x-device-session": session["token"]}
        path = "?path=/sample.txt"
        assert client.put(BASE + "/files" + path, content=b"original", headers=headers).is_success
        assert client.get(BASE + "/files", headers=headers).is_success
        text = client.get(BASE + "/text" + path, headers=headers).json()
        assert text["content"] == "original"
        save_headers = {**headers, "if-match": text["version"]}
        assert client.put(BASE + "/text" + path, content=b"new", headers=save_headers).is_success
        assert (
            client.put(BASE + "/text" + path, content=b"lost", headers=save_headers).status_code
            == 412
        )
        assert (
            client.post(BASE + "/download" + path, data={"session": session["token"]}).content
            == b"new"
        )
        client.cookies.set(
            "session", client.app.state.auth_manager.create_session("secondary", "other-admin")
        )
        assert client.get(BASE + "/files", headers=headers).status_code == 403
        client.cookies.set("session", client.app.state.owner)
        assert client.delete(BASE + "/files" + path, headers=headers).is_success
    assert client.get(BASE + "/files", headers=headers).status_code == 403
    with client.websocket_connect(BASE + "/terminal") as ws:
        assert ws.receive_text() == "ready"
        ws.send_json({"data": "ping"})
        assert ws.receive_bytes() == b"ping"
