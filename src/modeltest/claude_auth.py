"""Signing the grader in to Claude, and the Claude Code CLI it runs on.

The grader runs Claude Code through the Agent SDK (claude-agent-sdk ships the
CLI). Talos signs it in one of two ways:

1. **Sign-in in Talos.** `start_login()` runs `claude auth login --claudeai`
   with pipes, not a terminal: without a terminal the CLI prints the sign-in
   link and reads the code as one line from stdin. The admin opens the link in
   their own browser, signs in with the account the tests should use and pastes
   the code shown there; `submit_code()` writes it to the waiting CLI. The CLI
   keeps the sign-in in its config dir (data/modeltest/claude/.credentials.json,
   mode 600) and renews it itself. Only this kind of sign-in lets
   `claude auth status` name the account, plan and organisation.
2. **Pasted token.** Someone runs `claude setup-token` on their own machine and
   pastes the token (`set_token`). It is stored encrypted (src/secret_storage)
   and handed to the CLI in CLAUDE_CODE_OAUTH_TOKEN. Such a token may only send
   requests (scope user:inference), so account and plan stay unknown. A stored
   token wins over a saved sign-in.

The CLI itself: the copy bundled with claude-agent-sdk, unless an admin
installed a newer release from Talos (`start_update`). Releases come from
downloads.claude.ai, as in Anthropic's install.sh, and are checked against the
release manifest's SHA-256 before use.

Note, kept here on purpose: Anthropic's Agent SDK documentation says third
party products may not offer claude.ai login or subscription limits unless
Anthropic approved it. Using a subscription here was the operator's decision.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from typing import Any, Dict, Optional

from src.constants import DATA_DIR

logger = logging.getLogger(__name__)

TOKEN_PATH = os.path.join(DATA_DIR, "modeltest", "claude_token.enc")
CONFIG_DIR = os.path.join(DATA_DIR, "modeltest", "claude")
CLI_DIR = os.path.join(DATA_DIR, "modeltest", "cli")
RELEASES_URL = "https://downloads.claude.ai/claude-code-releases"
LOGIN_TIMEOUT_S = 15 * 60
CHECK_TIMEOUT_S = 45
RELEASE_CHECK_TTL_S = 6 * 3600
# What `claude setup-token` promises: one year.
SETUP_TOKEN_VALID_S = 365 * 24 * 3600

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]")
# A terminal UI draws the gap between words as a cursor jump, not as a space.
_MOVE = re.compile(r"\x1b\[\d*[CG]")
_URL = re.compile(r"https://[^\s\"'<>]+")
_TOKEN = re.compile(r"sk-ant-oat\d*-[A-Za-z0-9_\-]{20,}")
_VERSION = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.\-]+)?")

_lock = threading.Lock()
_login: Dict[str, Any] = {}
_update: Dict[str, Any] = {}
_releases: Dict[str, Any] = {}
_versions: Dict[tuple, Optional[str]] = {}


# ── The CLI ──────────────────────────────────────────────────────────────────


def bundled_cli() -> Optional[str]:
    """The Claude Code binary bundled with claude-agent-sdk."""
    try:
        import claude_agent_sdk

        base = os.path.join(os.path.dirname(claude_agent_sdk.__file__), "_bundled")
        for name in ("claude", "claude.exe"):
            path = os.path.join(base, name)
            if os.path.isfile(path):
                return path
    except Exception:
        pass
    return None


def installed_cli() -> Optional[Dict[str, str]]:
    """The release installed from Talos, if any: {"version", "path"}."""
    try:
        with open(os.path.join(CLI_DIR, "current.json"), encoding="utf-8") as f:
            data = json.load(f)
        path = os.path.join(CLI_DIR, os.path.basename(str(data["file"])))
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return {"version": str(data.get("version") or ""), "path": path}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def cli_source() -> Optional[str]:
    """Where the CLI in use comes from: installed, bundled or system."""
    if installed_cli():
        return "installed"
    if bundled_cli():
        return "bundled"
    return "system" if shutil.which("claude") else None


def cli_path() -> Optional[str]:
    """The Claude Code binary: installed from Talos, else bundled, else PATH."""
    inst = installed_cli()
    if inst:
        return inst["path"]
    return bundled_cli() or shutil.which("claude")


def cli_env(token: Optional[str] = None) -> Dict[str, str]:
    """Environment for a CLI process: its own config dir, and the token if
    one is stored (else the CLI uses the sign-in saved in its config dir)."""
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


def cli_version(path: Optional[str] = None) -> Optional[str]:
    """`claude --version`, remembered per binary."""
    path = path or cli_path()
    if not path:
        return None
    try:
        key = (path, os.path.getmtime(path))
    except OSError:
        return None
    if key in _versions:
        return _versions[key]
    version = None
    try:
        out = subprocess.run(
            [path, "--version"], capture_output=True, text=True, timeout=30, env=_proc_env()
        ).stdout
        m = _VERSION.search(out or "")
        version = m.group(0) if m else None
    except (OSError, subprocess.SubprocessError) as e:
        logger.warning("modelltest: %s --version failed: %s", path, e)
    _versions[key] = version
    return version


def _proc_env(token: Optional[str] = None) -> Dict[str, str]:
    return {**os.environ, **cli_env(token)}


# ── The stored token and the saved sign-in ───────────────────────────────────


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
        saved = data.get("saved_at")
        return {
            "present": True,
            "source": data.get("source"),
            "saved_at": saved,
            "expires_at": saved + SETUP_TOKEN_VALID_S if isinstance(saved, int) else None,
        }
    except (OSError, ValueError):
        return {"present": False}


def credentials_path() -> str:
    return os.path.join(CONFIG_DIR, ".credentials.json")


def has_saved_login() -> bool:
    return os.path.isfile(credentials_path())


def signed_in() -> bool:
    """Whether the grader has anything to sign in with."""
    return bool(get_token()) or has_saved_login()


STATUS_KEYS = (
    "loggedIn",
    "authMethod",
    "apiProvider",
    "email",
    "orgName",
    "subscriptionType",
    "planTier",
    "loginExpiresAt",
)


async def auth_status() -> Dict[str, Any]:
    """Who the CLI is signed in as (`claude auth status --json`), which CLI
    runs, and whether a newer release exists."""
    path = cli_path()
    info: Dict[str, Any] = {
        "cli": bool(path),
        "token": token_info(),
        "saved_login": has_saved_login(),
    }
    if path:
        version = await asyncio.to_thread(cli_version, path)
        info["cli_info"] = {"version": version, "source": cli_source()}
    info["releases"] = await asyncio.to_thread(check_releases)
    info["update"] = update_state()
    if not path:
        return info
    try:
        proc = await asyncio.create_subprocess_exec(
            path,
            "auth",
            "status",
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=_proc_env(),
        )
        out, _ = await asyncio.wait_for(proc.communicate(), 30)
        status = json.loads(out.decode("utf-8", "replace") or "{}")
        info["status"] = {k: status.get(k) for k in STATUS_KEYS if k in status}
    except Exception as e:
        info["status_error"] = str(e)[:300]
    return info


def logout() -> None:
    """Forget the stored token and the saved sign-in."""
    clear_token()
    path = cli_path()
    if path and has_saved_login():
        try:
            subprocess.run(
                [path, "auth", "logout"],
                capture_output=True,
                timeout=30,
                env=_proc_env(token=""),
            )
        except (OSError, subprocess.SubprocessError) as e:
            logger.warning("modelltest: claude auth logout failed: %s", e)
    if has_saved_login():
        try:
            os.remove(credentials_path())
        except OSError:
            pass


# ── Sign-in through Talos ────────────────────────────────────────────────────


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
    """Start `claude auth login` and wait for its link."""
    path = cli_path()
    if not path:
        raise RuntimeError("Claude Code ist nicht installiert (Paket claude-agent-sdk fehlt).")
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
        proc = _login.get("proc")
        if _login.get("state") != "waiting_code" or proc is None or proc.stdin is None:
            raise RuntimeError("Es wartet keine Anmeldung auf einen Code. Bitte neu starten.")
        _login["state"] = "checking"
    try:
        proc.stdin.write((code + "\n").encode("utf-8"))
        proc.stdin.flush()
    except OSError as e:
        with _lock:
            _login.update(state="failed", error=f"Claude Code nimmt keinen Code mehr an: {e}")
        cancel_login_process()
        return login_state()
    start = time.time()
    while time.time() - start < CHECK_TIMEOUT_S:
        state = login_state()
        if state.get("state") in ("done", "failed"):
            return state
        time.sleep(0.3)
    with _lock:
        if _login.get("state") == "checking":
            tail = _last_line(clean(_login.get("output", "")))
            _login["state"] = "failed"
            _login["error"] = "Claude Code hat die Anmeldung nicht abgeschlossen." + (
                f" Letzte Ausgabe: {tail}" if tail else ""
            )
            logger.warning(
                "modelltest: sign-in did not finish; CLI output: %r",
                _login.get("output", "")[-1500:],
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
        proc = _login.pop("proc", None)
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass


def _login_worker(path: str) -> None:
    env = {**os.environ, **cli_env(token="")}
    env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
    # Signing in has to fetch the account's profile, which "nonessential" covers.
    env.pop("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", None)
    if os.name != "nt":
        env["BROWSER"] = "/bin/true"
    try:
        proc = subprocess.Popen(
            [path, "auth", "login", "--claudeai"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            cwd=CONFIG_DIR,
        )
    except OSError as e:
        with _lock:
            _login.update(state="failed", error=f"Konnte Claude Code nicht starten: {e}")
        return
    with _lock:
        if _login.get("state") == "cancelled":
            proc.terminate()
            return
        _login["proc"] = proc
    timer = threading.Timer(LOGIN_TIMEOUT_S, proc.terminate)
    timer.daemon = True
    timer.start()
    buf = ""
    rc: Optional[int] = None
    try:
        assert proc.stdout is not None
        while True:
            chunk = proc.stdout.read1(4096)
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
        rc = proc.wait(timeout=15)
    except Exception as e:
        with _lock:
            if _login.get("state") not in ("failed", "cancelled"):
                _login.update(state="failed", error=str(e)[:300])
    finally:
        timer.cancel()
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
        text = clean(buf)
        ok = rc == 0 and "login successful" in text.lower()
        with _lock:
            if _login.get("state") in ("starting", "waiting_code", "checking"):
                if ok:
                    _login.update(state="done", url=None)
                else:
                    _login.update(
                        state="failed", error=failure_line(text) or "Anmeldung beendet ohne Erfolg."
                    )
            _login.pop("proc", None)
        if ok:
            # A stored token would win over the new sign-in.
            clear_token()
            try:
                os.chmod(credentials_path(), 0o600)
            except OSError:
                pass


_URL_PART = re.compile(r"[A-Za-z0-9\-._~%!$&'()*+,;=:@/?#\[\]]+")


def extract_url(text: str) -> Optional[str]:
    """The sign-in link in the CLI's output. A terminal wraps a long link over
    several lines; following lines that hold nothing but link characters are
    its continuation."""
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


def clean(raw: str) -> str:
    """CLI output as plain text: cursor jumps become spaces, escape sequences go."""
    return _ANSI.sub("", _MOVE.sub(" ", raw))


_PROMPT = re.compile(r"^.*?if prompted\s*>\s*", re.IGNORECASE)


def failure_line(text: str) -> str:
    """Why the sign-in failed, as the CLI said it. Claude Code 2.1 prints
    "Couldn't log in: That code wasn't accepted ..." right after its prompt."""
    lines = [_PROMPT.sub("", ln).strip() for ln in text.splitlines()]
    lines = [ln for ln in lines if ln]
    for ln in reversed(lines):
        low = ln.lower()
        if "couldn't log in" in low or "error" in low or "failed" in low:
            return ln[:300]
    return lines[-1][:300] if lines else ""


def _last_line(text: str) -> str:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1][:300] if lines else ""


# ── Releases and updating the CLI ────────────────────────────────────────────


def _fetch(url: str, timeout: float = 15) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Talos"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (fixed https host)
        return resp.read()


def check_releases(force: bool = False) -> Dict[str, Any]:
    """Latest and stable release of Claude Code, cached for a few hours."""
    with _lock:
        # A failed check is retried sooner, but not on every page load.
        ttl = 600 if _releases.get("error") else RELEASE_CHECK_TTL_S
        if not force and time.time() - _releases.get("checked_at", 0) < ttl:
            return dict(_releases)
    result: Dict[str, Any] = {"checked_at": time.time()}
    try:
        for channel in ("latest", "stable"):
            text = _fetch(f"{RELEASES_URL}/{channel}").decode("utf-8", "replace").strip()
            if not _VERSION.fullmatch(text):
                raise ValueError(f"unerwartete Antwort für {channel}: {text[:60]!r}")
            result[channel] = text
    except Exception as e:
        result["error"] = f"Release-Prüfung fehlgeschlagen: {e}"[:300]
    with _lock:
        _releases.clear()
        _releases.update(result)
        return dict(_releases)


def platform_key() -> str:
    """Platform name as in the release manifest, e.g. linux-arm64."""
    system = {"linux": "linux", "darwin": "darwin", "win32": "win32"}.get(sys.platform)
    if not system:
        raise RuntimeError(f"Betriebssystem {sys.platform} wird nicht unterstützt.")
    machine = platform.machine().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(machine)
    if not arch:
        raise RuntimeError(f"Prozessor {machine} wird nicht unterstützt.")
    key = f"{system}-{arch}"
    if system == "linux" and (
        os.path.exists("/lib/libc.musl-x86_64.so.1")
        or os.path.exists("/lib/libc.musl-aarch64.so.1")
    ):
        key += "-musl"
    return key


def update_state() -> Dict[str, Any]:
    with _lock:
        return {k: v for k, v in _update.items() if k != "thread"} or {"state": "idle"}


def start_update(version: str = "latest") -> Dict[str, Any]:
    """Download a Claude Code release in the background and use it from then on."""
    version = (version or "latest").strip()
    if version not in ("latest", "stable") and not _VERSION.fullmatch(version):
        raise ValueError("Version muss latest, stable oder x.y.z sein.")
    with _lock:
        if _update.get("state") == "downloading":
            raise RuntimeError("Es läuft schon ein Update.")
        _update.clear()
        _update.update(state="downloading", version=version, done=0, total=0, started=time.time())
    threading.Thread(target=_update_worker, args=(version,), daemon=True).start()
    return update_state()


def _update_worker(version: str) -> None:
    part = None
    try:
        if version in ("latest", "stable"):
            version = _fetch(f"{RELEASES_URL}/{version}").decode("utf-8", "replace").strip()
            if not _VERSION.fullmatch(version):
                raise RuntimeError(f"Unerwartete Versionsangabe: {version[:60]!r}")
        with _lock:
            _update["version"] = version
        key = platform_key()
        manifest = json.loads(_fetch(f"{RELEASES_URL}/{version}/manifest.json"))
        entry = (manifest.get("platforms") or {}).get(key)
        if not entry or not re.fullmatch(r"[0-9a-f]{64}", str(entry.get("checksum", ""))):
            raise RuntimeError(f"Version {version} gibt es nicht für {key}.")
        binary = os.path.basename(str(entry.get("binary") or "claude"))
        total = int(entry.get("size") or 0)
        with _lock:
            _update["total"] = total
        os.makedirs(CLI_DIR, exist_ok=True)
        name = f"claude-{version}" + (".exe" if binary.endswith(".exe") else "")
        target = os.path.join(CLI_DIR, name)
        part = target + ".part"
        digest = hashlib.sha256()
        req = urllib.request.Request(
            f"{RELEASES_URL}/{version}/{key}/{binary}", headers={"User-Agent": "Talos"}
        )
        with urllib.request.urlopen(req, timeout=60) as resp, open(part, "wb") as out:  # noqa: S310
            done = 0
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                with _lock:
                    _update["done"] = done
        if digest.hexdigest() != entry["checksum"]:
            raise RuntimeError("Prüfsumme stimmt nicht, Download verworfen.")
        os.chmod(part, 0o755)
        os.replace(part, target)
        part = None
        got = cli_version(target)
        if got != version:
            os.remove(target)
            raise RuntimeError(
                f"Die heruntergeladene CLI startet nicht richtig (meldet {got or 'nichts'})."
            )
        from core.atomic_io import atomic_write_json

        atomic_write_json(
            os.path.join(CLI_DIR, "current.json"),
            {"version": version, "file": name, "installed_at": int(time.time())},
        )
        _remove_old_releases(keep=name)
        with _lock:
            _update.update(state="done", finished=time.time())
        logger.info("modelltest: Claude Code %s installed for the grader", version)
    except Exception as e:
        with _lock:
            _update.update(state="failed", error=str(e)[:300])
        logger.warning("modelltest: Claude Code update failed: %s", e)
    finally:
        if part and os.path.exists(part):
            try:
                os.remove(part)
            except OSError:
                pass


def _remove_old_releases(keep: Optional[str]) -> None:
    try:
        names = os.listdir(CLI_DIR)
    except OSError:
        return
    for name in names:
        if name.startswith("claude-") and name != keep:
            try:
                os.remove(os.path.join(CLI_DIR, name))
            except OSError:
                pass


def use_bundled() -> Dict[str, Any]:
    """Go back to the CLI bundled with claude-agent-sdk."""
    with _lock:
        if _update.get("state") == "downloading":
            raise RuntimeError("Es läuft gerade ein Update.")
    try:
        os.remove(os.path.join(CLI_DIR, "current.json"))
    except FileNotFoundError:
        pass
    _remove_old_releases(keep=None)
    with _lock:
        _update.clear()
    return {"source": cli_source(), "version": cli_version()}
