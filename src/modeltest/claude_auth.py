"""Signing the grader in to Claude with a subscription, from the Talos UI.

The grader runs Claude Code through the Agent SDK (claude-agent-sdk ships the
CLI). For unattended jobs Claude Code takes a long-lived token from
`claude setup-token` in CLAUDE_CODE_OAUTH_TOKEN. Talos gets that token one of
two ways:

1. **Login in Talos.** `start_login()` runs `claude setup-token` in a
   pseudo-terminal, reads the sign-in link from its output and waits. The admin
   opens the link in their own browser, signs in with the company account and
   pastes the code shown there; `submit_code()` types it into the waiting CLI,
   which prints the token.
2. **Pasted token.** Someone runs `claude setup-token` on their own machine and
   pastes the token (`set_token`).

The token is stored encrypted (src/secret_storage) in data/modeltest and only
handed to the grader's CLI process. Talos itself never sees a password.

Note, kept here on purpose: Anthropic's Agent SDK documentation says third
party products may not offer claude.ai login or subscription limits unless
Anthropic approved it. Using a subscription here was the operator's decision.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import threading
import time
from typing import Any, Dict, Optional

from src.constants import DATA_DIR

logger = logging.getLogger(__name__)

TOKEN_PATH = os.path.join(DATA_DIR, "modeltest", "claude_token.enc")
CONFIG_DIR = os.path.join(DATA_DIR, "modeltest", "claude")
LOGIN_TIMEOUT_S = 15 * 60
CHECK_TIMEOUT_S = 45

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]")
# The CLI draws the gap between words as a cursor jump, not as a space.
_MOVE = re.compile(r"\x1b\[\d*[CG]")
_URL = re.compile(r"https://[^\s\"'<>]+")
_TOKEN = re.compile(r"sk-ant-oat\d*-[A-Za-z0-9_\-]{20,}")

_lock = threading.Lock()
_login: Dict[str, Any] = {}


# ── The CLI ──────────────────────────────────────────────────────────────────


def cli_path() -> Optional[str]:
    """The Claude Code binary: the one bundled with claude-agent-sdk, else PATH."""
    try:
        import claude_agent_sdk

        base = os.path.join(os.path.dirname(claude_agent_sdk.__file__), "_bundled")
        for name in ("claude", "claude.exe"):
            path = os.path.join(base, name)
            if os.path.isfile(path):
                return path
    except Exception:
        pass
    return shutil.which("claude")


def cli_env(token: Optional[str] = None) -> Dict[str, str]:
    """Environment for a CLI process: its own config dir, and the token."""
    os.makedirs(CONFIG_DIR, exist_ok=True)
    env = {
        "CLAUDE_CONFIG_DIR": CONFIG_DIR,
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    token = token if token is not None else get_token()
    if token:
        env["CLAUDE_CODE_OAUTH_TOKEN"] = token
    return env


# ── The stored token ─────────────────────────────────────────────────────────


def get_token() -> Optional[str]:
    from src.secret_storage import decrypt

    try:
        with open(TOKEN_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return decrypt(data["token"]) or None
    except (OSError, ValueError, KeyError):
        return None
    except Exception as e:
        logger.warning("modelltest: stored Claude token unreadable: %s", e)
        return None


def set_token(token: str, source: str = "eingefügt") -> None:
    from core.atomic_io import atomic_write_json
    from src.secret_storage import encrypt

    token = (token or "").strip()
    if not _TOKEN.fullmatch(token):
        raise ValueError(
            "Das sieht nicht nach einem Token aus „claude setup-token“ aus (sk-ant-oat…)."
        )
    os.makedirs(os.path.dirname(TOKEN_PATH), exist_ok=True)
    atomic_write_json(
        TOKEN_PATH, {"token": encrypt(token), "source": source, "saved_at": int(time.time())}
    )
    try:
        os.chmod(TOKEN_PATH, 0o600)
    except OSError:
        pass


def clear_token() -> bool:
    try:
        os.remove(TOKEN_PATH)
        return True
    except FileNotFoundError:
        return False


def token_info() -> Dict[str, Any]:
    try:
        with open(TOKEN_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return {"present": True, "source": data.get("source"), "saved_at": data.get("saved_at")}
    except (OSError, ValueError):
        return {"present": False}


async def auth_status() -> Dict[str, Any]:
    """What `claude auth status --json` says with the stored token."""
    path = cli_path()
    info = {"cli": bool(path), "token": token_info()}
    if not path or not info["token"]["present"]:
        return info
    try:
        proc = await asyncio.create_subprocess_exec(
            path,
            "auth",
            "status",
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={**os.environ, **cli_env()},
        )
        out, _ = await asyncio.wait_for(proc.communicate(), 30)
        status = json.loads(out.decode("utf-8", "replace") or "{}")
        info["status"] = {
            k: status.get(k)
            for k in (
                "loggedIn",
                "authMethod",
                "apiProvider",
                "email",
                "orgName",
                "subscriptionType",
            )
            if k in status
        } or status
    except Exception as e:
        info["status_error"] = str(e)[:300]
    return info


# ── Login through Talos ──────────────────────────────────────────────────────


def login_state() -> Dict[str, Any]:
    with _lock:
        state = {k: v for k, v in _login.items() if k in ("state", "url", "error", "started")}
    if (
        state.get("state") in ("starting", "waiting_code", "checking")
        and time.time() - state.get("started", 0) > LOGIN_TIMEOUT_S
    ):
        cancel_login()
        state = {"state": "failed", "error": "Anmeldung abgelaufen. Bitte neu starten."}
    return state or {"state": "idle"}


def start_login() -> Dict[str, Any]:
    """Start `claude setup-token` in a pseudo-terminal and wait for its link."""
    path = cli_path()
    if not path:
        raise RuntimeError("Claude Code ist nicht installiert (Paket claude-agent-sdk fehlt).")
    try:
        import pty  # noqa: F401  (Linux/macOS only, as in the Talos container)
    except ImportError:
        raise RuntimeError(
            "Die Anmeldung über Talos braucht ein Linux-System. Token stattdessen einfügen."
        )
    cancel_login()
    with _lock:
        _login.clear()
        _login.update(state="starting", started=time.time(), output="")
    thread = threading.Thread(target=_login_worker, args=(path,), daemon=True)
    thread.start()
    deadline = time.time() + 45
    while time.time() < deadline:
        state = login_state()
        if state.get("state") != "starting":
            return state
        time.sleep(0.3)
    return login_state()


def submit_code(code: str) -> Dict[str, Any]:
    code = (code or "").strip()
    if not code:
        raise ValueError("Bitte den Code aus dem Browser einfügen.")
    with _lock:
        fd = _login.get("fd")
        if _login.get("state") != "waiting_code" or fd is None:
            raise RuntimeError("Es wartet keine Anmeldung auf einen Code. Bitte neu starten.")
        _login["state"] = "checking"
    # Claude Code's prompt is a terminal UI (Ink): a chunk "code\r" arrives as
    # one input event and counts as pasted text, so the Enter inside it never
    # submits. Type the code, pause, then press Enter on its own.
    os.write(fd, code.encode("utf-8"))
    time.sleep(0.4)
    os.write(fd, b"\r")
    start = time.time()
    pressed_again = False
    while time.time() - start < CHECK_TIMEOUT_S:
        state = login_state()
        if state.get("state") in ("done", "failed"):
            return state
        if not pressed_again and time.time() - start > 8:
            pressed_again = True  # in case the first Enter still went into the paste
            try:
                os.write(fd, b"\r")
            except OSError:
                pass
        time.sleep(0.5)
    with _lock:
        if _login.get("state") == "checking":
            tail = _last_line(clean(_login.get("output", "")))
            _login["state"] = "failed"
            _login["error"] = "Claude Code hat nach dem Code kein Token geliefert." + (
                f" Letzte Ausgabe: {tail}" if tail else ""
            )
            logger.warning(
                "modelltest: sign-in got no token; CLI output: %r", _login.get("output", "")[-1500:]
            )
    cancel_login_process()
    return login_state()


def cancel_login() -> None:
    with _lock:
        _login["state"] = "cancelled"
    cancel_login_process()


def cancel_login_process() -> None:
    """End the CLI process of a sign-in, keeping its state."""
    with _lock:
        pid = _login.get("pid")
        fd = _login.get("fd")
    if pid:
        try:
            os.kill(pid, 15)
        except OSError:
            pass
    if fd is not None:
        try:
            os.close(fd)
        except OSError:
            pass
    with _lock:
        _login.pop("pid", None)
        _login.pop("fd", None)


def _login_worker(path: str) -> None:
    import pty
    import select

    try:
        env = {
            **os.environ,
            **cli_env(token=""),
            "TERM": "xterm-256color",
            "COLUMNS": "400",
            "BROWSER": "/bin/true",
        }
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        pid, fd = pty.fork()
    except OSError as e:
        with _lock:
            _login.update(state="failed", error=f"Konnte Claude Code nicht starten: {e}")
        return
    if pid == 0:  # child
        try:
            os.execve(path, [path, "setup-token"], env)
        finally:
            os._exit(127)
    _set_winsize(fd, 50, 400)  # wide, so link and token are not wrapped
    with _lock:
        _login.update(pid=pid, fd=fd)
    buf = ""
    try:
        while True:
            with _lock:
                if (
                    _login.get("state") in ("cancelled",)
                    or time.time() - _login.get("started", 0) > LOGIN_TIMEOUT_S
                ):
                    break
            ready, _, _ = select.select([fd], [], [], 0.5)
            if not ready:
                continue
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk.decode("utf-8", "replace")
            text = clean(buf)
            with _lock:
                _login["output"] = buf[-4000:]
                if _login.get("state") == "starting":
                    url = extract_url(text)
                    if url:
                        _login.update(state="waiting_code", url=url)
            token = extract_token(text)
            if token:
                set_token(token, source="Anmeldung in Talos")
                with _lock:
                    _login.update(state="done", url=None)
                break
            if _login.get("state") == "checking" and rejected(text):
                with _lock:
                    _login.update(state="failed", error=_error_line(text))
                break
    except Exception as e:
        with _lock:
            # submit_code may have ended the process and set its own error.
            if _login.get("state") not in ("failed", "cancelled"):
                _login.update(state="failed", error=str(e)[:300])
    finally:
        with _lock:
            if _login.get("state") in ("starting", "waiting_code", "checking"):
                _login.update(
                    state="failed",
                    error=_last_line(clean(buf)) or "Anmeldung beendet ohne Token.",
                )
        try:
            os.kill(pid, 15)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass
        with _lock:
            _login.pop("pid", None)
            _login.pop("fd", None)


def _set_winsize(fd: int, rows: int, cols: int) -> None:
    """Terminal size for the CLI. COLUMNS alone does not reach a terminal UI."""
    try:
        import fcntl
        import struct
        import termios

        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except Exception:
        pass


_URL_PART = re.compile(r"[A-Za-z0-9\-._~%!$&'()*+,;=:@/?#\[\]]+")


def extract_url(text: str) -> Optional[str]:
    """The sign-in link in the CLI's output. A terminal UI wraps a long link
    over several lines; following lines that hold nothing but link characters
    are its continuation."""
    lines = [ln.strip() for ln in text.splitlines()]
    for i, line in enumerate(lines):
        m = _URL.search(line)
        if not m or not ("oauth" in m.group(0) or "claude" in m.group(0)):
            continue
        url = m.group(0)
        if m.end() == len(line):  # the link runs to the end of the line: may continue
            for nxt in lines[i + 1 :]:
                if nxt and _URL_PART.fullmatch(nxt) and "://" not in nxt:
                    url += nxt
                else:
                    break
        return url.rstrip(".,)")
    return None


_TOKEN_PART = re.compile(r"[A-Za-z0-9_\-]+")
_TOKEN_START = re.compile(r"sk-ant-oat\d*-[A-Za-z0-9_\-]*")


def extract_token(text: str) -> Optional[str]:
    """The token `setup-token` prints, joined again if the terminal wrapped it."""
    lines = [ln.strip() for ln in text.splitlines()]
    for i, line in enumerate(lines):
        m = _TOKEN_START.search(line)
        if not m:
            continue
        token = m.group(0)
        if m.end() == len(line):
            for nxt in lines[i + 1 :]:
                if nxt and _TOKEN_PART.fullmatch(nxt):
                    token += nxt
                else:
                    break
        if _TOKEN.fullmatch(token):
            return token
    return None


def clean(raw: str) -> str:
    """Terminal output as plain text: cursor jumps become spaces, escape
    sequences go."""
    return _ANSI.sub("", _MOVE.sub(" ", raw))


def rejected(text: str) -> bool:
    """Whether the CLI turned the code down. Claude Code 2.1 says "OAuth error:
    That code wasn't accepted ... Press Enter to retry"; older ones said invalid
    or failed."""
    low = " ".join(text.lower().split())
    return (
        "oauth error" in low
        or "press enter to retry" in low
        or ("error" in low and ("invalid" in low or "failed" in low))
    )


def _error_line(text: str) -> str:
    lines = [ln.strip() for ln in text.splitlines() if "error" in ln.lower()]
    return lines[-1][:300] if lines else _last_line(text)


def _last_line(text: str) -> str:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1][:300] if lines else ""
