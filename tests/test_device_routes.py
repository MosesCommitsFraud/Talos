"""Exercise the browser endpoints against a loopback SSH server, never the host shell."""

from types import SimpleNamespace

import asyncssh
import pytest
from fastapi import FastAPI, WebSocketDisconnect
from fastapi.testclient import TestClient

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

        def password_auth_supported(self):
            return True

        def validate_password(self, username, password):
            return username == "operator" and password == "test-only"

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
    app.state.auth_manager = SimpleNamespace(
        get_username_for_token=lambda token: token,
        verify_password=lambda user, password: user == "owner" and password == "talos-test",
        is_admin=lambda user: user in ("owner", "secondary"),
    )
    monkeypatch.setattr(device, "attempts", device.RateLimiter(5, 60))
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
            TALOS_ADMIN_USER="owner",
            AUTH_ENABLED="true",
            TALOS_SESSION_COOKIE="session",
        ).items():
            monkeypatch.setenv(name, value)
        browser.cookies.set("session", "owner")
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
    client.cookies.set("session", "secondary")
    assert client.get(BASE + "/status").json() == {"files": True, "shell": False}
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(BASE + "/terminal"):
        pass
    client.cookies.set("session", "owner")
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
        ws.send_text("test-only")
        assert ws.receive_text() == "ready"
        client.app.state.auth_manager.is_admin = lambda user: False
        ws.send_json({"data": "ping"})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_bytes()


def test_terminal(client):
    with client.websocket_connect(BASE + "/terminal") as ws:
        ws.send_text("incorrect")
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    with client.websocket_connect(BASE + "/terminal") as ws:
        ws.send_text("test-only")
        assert ws.receive_text() == "ready"
        ws.send_json({"cols": 90, "rows": 24})
        ws.send_json({"data": "ping"})
        assert ws.receive_bytes() == b"ping"


def test_personal_files(client, monkeypatch, tmp_path):
    monkeypatch.setenv("DEVICE_ADMIN_KEY", str(tmp_path / "admin-key"))
    monkeypatch.delenv("DEVICE_FILE_USER")
    assert client.get(BASE + "/files").status_code == 503
    for route in ["/terminal", "/sftp"]:
        with client.websocket_connect(BASE + route) as ws:
            ws.send_text("test-only")
            with pytest.raises(WebSocketDisconnect):
                ws.receive_text()
    with client.websocket_connect(BASE + "/sftp") as ws:
        ws.send_text("talos-test")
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
        client.cookies.set("session", "secondary")
        assert client.get(BASE + "/files", headers=headers).status_code == 403
        client.cookies.set("session", "owner")
        assert client.delete(BASE + "/files" + path, headers=headers).is_success
    assert client.get(BASE + "/files", headers=headers).status_code == 403
    with client.websocket_connect(BASE + "/terminal") as ws:
        ws.send_text("talos-test")
        assert ws.receive_text() == "ready"
        ws.send_json({"data": "ping"})
        assert ws.receive_bytes() == b"ping"
