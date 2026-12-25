"""Device maintenance with optional jailed shares and tab-scoped Unix sessions."""

import asyncio
import hashlib
import logging
import os
import secrets
import stat
import time
from contextlib import suppress
from dataclasses import dataclass, field
from urllib.parse import quote

import asyncssh
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import StreamingResponse
from starlette.requests import HTTPConnection

from src.rate_limiter import RateLimiter

log = logging.getLogger(__name__)
attempts = RateLimiter(5, 60)
router = APIRouter(prefix="/api/admin/device")


@dataclass
class PersonalSession:
    cookie: str = field(repr=False)
    ssh: asyncssh.SSHClientConnection
    last_use: float = field(default_factory=time.monotonic)
    active: int = 0


# The owning browser tab keeps a WebSocket open for the life of each SFTP login.
personal_sessions: dict[str, PersonalSession] = {}


def cookie(conn):
    return conn.cookies.get(os.getenv("TALOS_SESSION_COOKIE", "talos_session"))


def admin(conn: HTTPConnection):
    auth = conn.app.state.auth_manager
    user = auth.get_username_for_token(cookie(conn))
    if os.getenv("AUTH_ENABLED", "true").lower() != "true" or not user or not auth.is_admin(user):
        raise HTTPException(403, "Admin session required")
    return user


def configured():
    return bool(os.getenv("DEVICE_HOST") and os.getenv("DEVICE_ORIGIN", "").startswith("https://"))


def shell_allowed(user):
    return bool(
        configured()
        and os.getenv("DEVICE_SHELL_USER")
        and user == os.getenv("TALOS_ADMIN_USER", "admin").strip().lower()
    )


def connect(**kwargs):
    return asyncssh.connect(
        os.environ["DEVICE_HOST"],
        port=int(os.getenv("DEVICE_PORT", "22")),
        known_hosts=os.getenv("DEVICE_KNOWN_HOSTS", "/run/device/known_hosts"),
        config=None,
        agent_path=None,
        connect_timeout=15,
        keepalive_interval=15,
        **kwargs,
    )


@router.get("/status")
def status(response: Response, user=Depends(admin)):
    response.headers["Cache-Control"] = "no-store"
    result = {
        "files": bool(configured() and os.getenv("DEVICE_FILE_USER")),
        "shell": shell_allowed(user),
    }
    if shell_allowed(user):
        result["account"] = os.environ["DEVICE_SHELL_USER"]
        result["talosLogin"] = bool(os.getenv("DEVICE_ADMIN_KEY"))
    return result


async def files(request: Request, user=Depends(admin)):
    origin = request.headers.get("origin")
    if (origin or request.method != "GET") and origin != os.getenv("DEVICE_ORIGIN", ""):
        raise HTTPException(403, "Invalid origin")
    token = request.headers.get("x-device-session")
    if request.method == "POST" and request.url.path.endswith("/download"):
        token = (await request.form()).get("session", "")
    if token is not None:
        session = personal_sessions.get(token) if isinstance(token, str) else None
        if not session or not shell_allowed(user) or session.cookie != cookie(request):
            raise HTTPException(403, "Device login required")
        session.active += 1
        try:
            async with session.ssh.start_sftp_client() as sftp:
                yield user, sftp
        except asyncssh.SFTPPermissionDenied as exc:
            raise HTTPException(403, "Permission denied") from exc
        except asyncssh.SFTPError as exc:
            raise HTTPException(409, "Device rejected operation") from exc
        except (asyncssh.Error, OSError) as exc:
            raise HTTPException(502, "Device connection failed") from exc
        finally:
            session.active -= 1
            session.last_use = time.monotonic()
        return
    if not configured() or not os.getenv("DEVICE_FILE_USER"):
        raise HTTPException(503, "Device not configured")
    try:
        async with connect(
            username=os.environ["DEVICE_FILE_USER"],
            client_keys=[os.getenv("DEVICE_FILE_KEY", "/run/device/id_ed25519")],
            preferred_auth="publickey",
        ) as ssh:
            async with ssh.start_sftp_client() as sftp:
                yield user, sftp
    except (asyncssh.SFTPNoSuchFile, asyncssh.SFTPNoSuchPath) as exc:
        raise HTTPException(404, "Missing file") from exc
    except asyncssh.SFTPPermissionDenied as exc:
        raise HTTPException(403, "Permission denied") from exc
    except (asyncssh.SFTPFailure, asyncssh.SFTPFileAlreadyExists, asyncssh.SFTPDirNotEmpty) as exc:
        raise HTTPException(409, "Device rejected operation") from exc
    except (asyncssh.Error, OSError, ValueError) as exc:
        log.warning("Device SFTP error: %s", type(exc).__name__)
        raise HTTPException(502, "Device connection failed") from exc


async def check_path(sftp, path, *, directory=False, create=False):
    if path == "/" and directory:
        return
    parts = path.split("/")
    if (
        parts[0]
        or len(parts) < 2
        or len(parts) > 128
        or any(p in ("", ".", "..") or "\x00" in p for p in parts[1:])
    ):
        raise HTTPException(400, "Invalid path")
    current = ""
    for i, part in enumerate(parts[1:], 1):
        current += "/" + part
        last = i == len(parts) - 1
        if last and create:
            return
        mode = (await sftp.lstat(current)).permissions or 0
        if last and not directory and stat.S_ISREG(mode):
            return "file"
        if not stat.S_ISDIR(mode):
            raise HTTPException(400, "Unsupported path")
    return "dir"


@router.get("/files")
async def listing(response: Response, path: str = "/", session=Depends(files)):
    _, sftp = session
    await check_path(sftp, path, directory=True)
    entries = []
    async for item in sftp.scandir(path):
        if item.filename in (".", ".."):
            continue
        a = item.attrs
        mode = a.permissions or 0
        kind = "dir" if stat.S_ISDIR(mode) else "file" if stat.S_ISREG(mode) else "other"
        entries.append(dict(name=item.filename, kind=kind, size=a.size, modified=a.mtime))
    free = total = None
    with suppress(asyncssh.SFTPOpUnsupported):
        fs = await sftp.statvfs(path)
        free, total = fs.bavail * fs.frsize, fs.blocks * fs.frsize
    response.headers["Cache-Control"] = "no-store"
    return dict(entries=entries, free=free, total=total)


@router.put("/files")
async def upload(request: Request, path: str, session=Depends(files)):
    user, sftp = session
    await check_path(sftp, path, create=True)
    tmp = path.rsplit("/", 1)[0] + "/.talos-" + secrets.token_hex(16)
    stream = await sftp.open(tmp, "xb")
    try:
        async with stream:
            async for data in request.stream():
                if data:
                    await stream.write(data)
        # Standard SFTP rename refuses existing destinations.
        if admin(request) != user:
            raise HTTPException(403, "Session expired")
        await sftp.rename(tmp, path)
    except BaseException:
        with suppress(asyncssh.Error, OSError):
            await sftp.remove(tmp)
        raise
    log.info("Device upload by %r: %r", user, path)
    return {"ok": True}


@router.post("/download")
@router.get("/download")
async def download(path: str, session=Depends(files)):
    user, sftp = session
    if await check_path(sftp, path) != "file":
        raise HTTPException(400, "File required")
    stream = await sftp.open(path, "rb")
    log.info("Device download by %r: %r", user, path)

    async def chunks():
        async with stream:
            while data := await stream.read(256 * 1024):
                yield data

    name = quote(path.rsplit("/", 1)[1], safe="")
    return StreamingResponse(
        chunks(),
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{name}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


MAX_TEXT = 1024 * 1024


@router.get("/text")
@router.put("/text")
async def text_file(request: Request, response: Response, path: str, session=Depends(files)):
    user, sftp = session
    if not request.headers.get("x-device-session"):
        raise HTTPException(403, "Personal SFTP login required")
    if await check_path(sftp, path) != "file":
        raise HTTPException(400, "Regular file required")
    response.headers["Cache-Control"] = "no-store"
    save = request.method == "PUT"
    if save:
        data = bytearray()
        async for part in request.stream():
            if len(data) + len(part) > MAX_TEXT:
                raise HTTPException(413, "File too large")
            data.extend(part)
        if b"\x00" in data:
            raise HTTPException(415, "Binary file")
        try:
            data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "UTF-8 required") from exc
    # Open an existing file without truncation. Preserve its owner, ACLs and mode.
    async with sftp.open(path, "r+b" if save else "rb") as stream:
        original = await stream.read(MAX_TEXT + 1)
        if len(original) > MAX_TEXT or b"\x00" in original:
            raise HTTPException(415, "Only small text files supported")
        try:
            content = original.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "UTF-8 required") from exc
        version = hashlib.sha256(original).hexdigest()
        if not save:
            return {"content": content, "version": version}
        if request.headers.get("if-match") != version:
            raise HTTPException(412, "File changed")
        if data:
            await stream.write(bytes(data), 0)
        await stream.truncate(len(data))
    log.info("Device edit by %r: %r", user, path)
    return {"ok": True}


@router.delete("/files")
async def delete(path: str, session=Depends(files)):
    user, sftp = session
    if await check_path(sftp, path) == "dir":
        await sftp.rmdir(path)
    else:
        await sftp.remove(path)
    log.info("Device delete by %r: %r", user, path)
    return {"ok": True}


async def bridge(ws, process, user):
    last_input = time.monotonic()

    async def receive():
        nonlocal last_input
        while True:
            msg = await ws.receive_json()
            if admin(ws) != user:
                return
            if "data" in msg:
                last_input = time.monotonic()
                process.stdin.write(msg["data"].encode())
                await process.stdin.drain()
            elif "cols" in msg:
                process.change_terminal_size(
                    min(500, max(1, int(msg["cols"]))), min(250, max(1, int(msg["rows"])))
                )

    async def send():
        while data := await process.stdout.read(32768):
            await ws.send_bytes(data)

    async def watch():
        while time.monotonic() - last_input < 600 and admin(ws) == user and shell_allowed(user):
            await asyncio.sleep(5)

    tasks = [asyncio.create_task(fn()) for fn in (receive, send, watch)]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def personal_login(ws, ssh, user):
    token = secrets.token_urlsafe(32)
    async with ssh.start_sftp_client() as sftp:
        home = await sftp.realpath(".")
    session = PersonalSession(cookie(ws), ssh)
    personal_sessions[token] = session
    try:
        log.info("Device SFTP login by %r", user)
        await ws.send_json({"token": token, "home": home})
        while not ssh.is_closed() and shell_allowed(user) and admin(ws) == user:
            if not session.active and time.monotonic() - session.last_use >= 600:
                break
            try:
                await asyncio.wait_for(ws.receive_text(), 5)
                break
            except asyncio.TimeoutError:
                continue
    finally:
        personal_sessions.pop(token, None)


@router.websocket("/sftp")
@router.websocket("/terminal")
async def terminal(ws: WebSocket):
    try:
        user = admin(ws)
    except HTTPException:
        return await ws.close(1008)
    origin = os.getenv("DEVICE_ORIGIN", "")
    if not shell_allowed(user) or ws.headers.get("origin") != origin or not attempts.check(user):
        return await ws.close(1008)
    await ws.accept()
    try:
        password = await asyncio.wait_for(ws.receive_text(), 20)
        if not password or len(password) > 1024 or admin(ws) != user:
            return await ws.close(1008)
        if key_path := os.getenv("DEVICE_ADMIN_KEY"):
            auth = ws.app.state.auth_manager
            if not await asyncio.to_thread(auth.verify_password, user, password):
                return await ws.close(1008)
            # A Talos password reset alone must never grant Unix access.
            key = await asyncio.to_thread(asyncssh.read_private_key, key_path, passphrase=password)
            options = {"client_keys": [key], "preferred_auth": "publickey"}
        else:
            options = {"password": password, "client_keys": None, "preferred_auth": "password"}
        del password
        async with connect(
            username=os.environ["DEVICE_SHELL_USER"], kbdint_auth=False, **options
        ) as ssh:
            if admin(ws) != user:
                return await ws.close(1008)
            if ws.url.path.endswith("/sftp"):
                await personal_login(ws, ssh, user)
                return await ws.close()
            async with ssh.create_process(
                term_type="xterm-256color", encoding=None, stderr=asyncssh.STDOUT
            ) as process:
                log.info("Device terminal opened by %r", user)
                await ws.send_text("ready")
                await bridge(ws, process, user)
        await ws.close()
    except WebSocketDisconnect:
        pass
    except (
        asyncssh.Error,
        HTTPException,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
    ) as exc:
        log.warning("Device terminal for %r: %s", user, type(exc).__name__)
        await ws.close(1008)
