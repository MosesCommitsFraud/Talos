"""
tool_execution.py

Tool dispatcher and result formatter for the agent loop.
Routes tool blocks to MCP servers or native implementations.

Extracted from agent_tools.py.
"""

import asyncio
import collections
import json
import logging
import os
import pathlib
import re
import sys
import time
from typing import Any, Awaitable, Callable, Dict, Optional, Tuple

from src.tool_security import is_tool_blocked_for_owner, owner_is_admin_or_single_user

# Persistent working directory for agent subprocesses.
# Resolves to <repo_root>/data, which is the bind-mounted volume in Docker
# (/app/data) and the local data directory for manual installs.
# Using this as cwd and HOME prevents the agent from silently creating files
# in ephemeral container layers that are lost on the next rebuild.
_AGENT_WORKDIR = str(pathlib.Path(__file__).parent.parent / "data")

MAX_OUTPUT_CHARS = 10_000
MAX_READ_CHARS = 20_000
MAX_DIFF_LINES = 400  # cap unified-diff size returned to the UI


def _unified_diff(old: str, new: str, path: str) -> Optional[Dict[str, Any]]:
    """Build a unified diff of a file write for display in the chat.

    Returns {"text": <unified diff>, "added": N, "removed": M, "new_file": bool}
    or None when there's no textual change. Truncates very large diffs.
    """
    if old == new:
        return None
    import difflib

    old_lines = old.splitlines()
    new_lines = new.splitlines()
    label = path or "file"
    diff_lines = list(
        difflib.unified_diff(
            old_lines,
            new_lines,
            fromfile=f"a/{label}",
            tofile=f"b/{label}",
            lineterm="",
        )
    )
    added = sum(1 for l in diff_lines if l.startswith("+") and not l.startswith("+++"))
    removed = sum(1 for l in diff_lines if l.startswith("-") and not l.startswith("---"))
    truncated = False
    if len(diff_lines) > MAX_DIFF_LINES:
        diff_lines = diff_lines[:MAX_DIFF_LINES]
        truncated = True
    text = "\n".join(diff_lines)
    if truncated:
        text += f"\n… diff truncated at {MAX_DIFF_LINES} lines"
    return {
        "text": text,
        "added": added,
        "removed": removed,
        "new_file": old == "",
        "file": os.path.basename(path) or (path or "file"),
    }


async def _do_edit_file(content: str, workspace: Optional[str] = None) -> Dict[str, Any]:
    """Exact string-replacement edit of an on-disk file.

    content is JSON: {"path", "old_string", "new_string", "replace_all"?}.
    Fails if old_string is missing or non-unique (unless replace_all) so the
    model can't silently edit the wrong place. Returns a unified diff for the UI.
    Confined to the workspace when one is set (same policy as write_file).
    """
    try:
        args = json.loads(content) if content.strip().startswith("{") else {}
    except (json.JSONDecodeError, TypeError):
        args = {}
    raw_path = (args.get("path") or "").strip()
    old = args.get("old_string", "")
    new = args.get("new_string", "")
    replace_all = bool(args.get("replace_all", False))
    if not raw_path:
        return {"error": "edit_file: path required", "exit_code": 1}
    # Confine to the workspace when set, else the same allowlist + sensitive-file
    # policy as read/write_file.
    try:
        path = (
            _resolve_tool_path_in_workspace(workspace, raw_path)
            if workspace
            else _resolve_tool_path(raw_path)
        )
    except ValueError as e:
        return {"error": f"edit_file: {e}", "exit_code": 1}
    if old == "":
        return {
            "error": "edit_file: old_string required (use write_file to create a file)",
            "exit_code": 1,
        }
    if old == new:
        return {"error": "edit_file: old_string and new_string are identical", "exit_code": 1}

    def _apply():
        with open(path, "r", encoding="utf-8") as f:
            original = f.read()
        count = original.count(old)
        if count == 0:
            return original, None, "not_found"
        if count > 1 and not replace_all:
            return original, None, f"not_unique:{count}"
        updated = original.replace(old, new) if replace_all else original.replace(old, new, 1)
        with open(path, "w", encoding="utf-8") as f:
            f.write(updated)
        return original, updated, "ok"

    try:
        original, updated, status = await asyncio.to_thread(_apply)
    except FileNotFoundError:
        return {
            "error": f"edit_file: {path}: not found (use write_file to create it)",
            "exit_code": 1,
        }
    except (IsADirectoryError, UnicodeDecodeError):
        return {"error": f"edit_file: {path}: not an editable text file", "exit_code": 1}
    except PermissionError:
        return {"error": f"edit_file: {path}: permission denied", "exit_code": 1}
    except OSError as e:
        return {"error": f"edit_file: {path}: {e}", "exit_code": 1}

    if status == "not_found":
        return {
            "error": f"edit_file: old_string not found in {path}. Read the file and match it exactly.",
            "exit_code": 1,
        }
    if status.startswith("not_unique"):
        n = status.split(":", 1)[1]
        return {
            "error": f"edit_file: old_string is not unique in {path} ({n} matches). Add surrounding context or set replace_all=true.",
            "exit_code": 1,
        }

    n = original.count(old)
    result = {"output": f"Edited {path} ({n} replacement{'s' if n != 1 else ''})", "exit_code": 0}
    diff = _unified_diff(original, updated, path)
    if diff:
        result["diff"] = diff
    return result


# ---------------------------------------------------------------------------
# Path confinement for read_file / write_file
# ---------------------------------------------------------------------------
# read_file + write_file are admin-only tools, but the path the agent
# supplies is model-controlled. Prompt-injection in an admin's chat can
# weaponise "read /etc/shadow" or "write ~/.ssh/authorized_keys" without
# the admin noticing.
#
# Policy:
#   1. Sensitive-subpath deny list — checked FIRST. Blocks .ssh,
#      .gnupg, shell rc files, token/env files even if the root above
#      them is on the allowlist.
#   2. Allowlist — only the directories the agent legitimately needs
#      (project data/, system tmp). $HOME is NOT on the default list.
#   3. Opt-in extra roots — admin can add broader roots via the
#      "tool_path_extra_roots" setting (list of path strings).
# ---------------------------------------------------------------------------

_SENSITIVE_BASENAMES: set[str] = {
    ".ssh",
    ".gnupg",
    ".gitconfig",
    ".bashrc",
    ".bash_profile",
    ".bash_logout",
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".profile",
    ".tcshrc",
    ".cshrc",
    ".env",
    ".netrc",
}

_SENSITIVE_FILE_PATTERNS: tuple[str, ...] = (
    "authorized_keys",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "known_hosts",
)


def _is_sensitive_path(resolved: str) -> bool:
    """Return True if *resolved* falls under a sensitive directory or
    matches a sensitive filename — regardless of what root it sits under.
    """
    parts = resolved.split(os.sep)
    filenames: set[str] = {parts[-1]} if parts else set()

    # Check if any path component is a sensitive directory.
    for part in parts:
        if part in _SENSITIVE_BASENAMES:
            return True

    # Check filename against known sensitive files.
    for pat in _SENSITIVE_FILE_PATTERNS:
        if pat in filenames:
            return True

    return False


def _tool_path_roots() -> list[str]:
    """Return the list of directory roots that read_file / write_file
    may touch. Default: project data/ + system temp dirs. Extra roots
    are loaded from the ``tool_path_extra_roots`` setting.
    """
    roots: list[str] = []

    # Project data directory — the agent's primary workspace.
    from src.constants import DATA_DIR

    roots.append(DATA_DIR)

    # /tmp (and its macOS realpath /private/tmp).
    roots.append("/tmp")
    try:
        private_tmp = os.path.realpath("/tmp")
        if private_tmp != "/tmp":
            roots.append(private_tmp)
    except OSError:
        pass

    # $TMPDIR — per-user temp root on macOS (e.g. /var/folders/.../T/).
    tmpdir = os.environ.get("TMPDIR")
    if tmpdir:
        roots.append(tmpdir)

    # Opt-in extra roots from settings.
    try:
        from src.settings import get_setting

        extra = get_setting("tool_path_extra_roots")
        if isinstance(extra, list):
            roots.extend(str(r) for r in extra if r)
    except Exception:
        pass

    # Deduplicate; resolve symlinks so containment is unambiguous.
    seen: set[str] = set()
    out: list[str] = []
    for r in roots:
        try:
            real = os.path.realpath(r)
        except OSError:
            continue
        if real in seen:
            continue
        seen.add(real)
        out.append(real)
    return out


def _resolve_tool_path(raw_path: str) -> str:
    """Resolve and confine a model-supplied path.

    Order of checks:
      1. Non-empty path.
      2. Sensitive-subpath deny list (blocks .ssh, .gnupg, etc.
         even when the root is on the allowlist).
      3. Allowlist containment (must land under one of the roots).

    Returns the realpath on success. Raises ValueError on rejection.
    Symlinks are resolved before comparison.
    """
    if raw_path is None or not str(raw_path).strip():
        raise ValueError("path is required")
    expanded = os.path.expanduser(str(raw_path).strip())
    resolved = os.path.realpath(expanded)

    if _is_sensitive_path(resolved):
        raise ValueError(
            f"path '{raw_path}' is inside a sensitive directory "
            f"(e.g. .ssh, .gnupg) or matches a sensitive filename"
        )

    for root in _tool_path_roots():
        if resolved == root:
            return resolved
        try:
            common = os.path.commonpath([resolved, root])
        except ValueError:
            continue
        if common == root:
            return resolved
    raise ValueError(f"path '{raw_path}' is outside the allowed roots")


def _resolve_tool_path_in_workspace(workspace: str, raw_path: str) -> str:
    """Confine a model-supplied path to the active workspace.

    Layered on top of upstream's path policy: the workspace is the allowed
    root (relative paths resolve under it; paths that escape it are rejected),
    and the sensitive-file deny list (.ssh, .gnupg, id_rsa, …) still applies
    inside it. When no workspace is set, callers use _resolve_tool_path (the
    default data/tmp allowlist) instead.
    """
    if raw_path is None or not str(raw_path).strip():
        raise ValueError("path is required")
    base = os.path.realpath(workspace)
    expanded = os.path.expanduser(str(raw_path).strip())
    candidate = expanded if os.path.isabs(expanded) else os.path.join(base, expanded)
    resolved = os.path.realpath(candidate)
    if _is_sensitive_path(resolved):
        raise ValueError(
            f"path '{raw_path}' is inside a sensitive directory "
            f"(e.g. .ssh, .gnupg) or matches a sensitive filename"
        )
    if resolved != base:
        # normcase so containment holds on case-insensitive filesystems
        # (Windows, default macOS): it lowercases on Windows and is a no-op on
        # POSIX. commonpath raises ValueError across Windows drives (C: vs D:)
        # or mixed abs/rel — both mean "outside", so the except rejects them.
        nbase = os.path.normcase(base)
        try:
            if os.path.commonpath([os.path.normcase(resolved), nbase]) != nbase:
                raise ValueError
        except ValueError:
            raise ValueError(f"path '{raw_path}' is outside the workspace ({workspace})")
    return resolved


# Bash + python tools run with NO time limit (0 = unlimited): real workloads
# (model training, big data crunches, long installs) must not be killed
# mid-flight. The user can always cancel via the chat stop button — when the
# SSE stream is torn down, the asyncio task running the subprocess gets
# cancelled and the subprocess is killed by the finally block.
DEFAULT_BASH_TIMEOUT = 0  # 0 = unlimited
DEFAULT_PYTHON_TIMEOUT = 0

# How often to push a progress event while a long-running subprocess
# is still in flight. The frontend cares about "alive" more than
# "every-byte" — 2s is the sweet spot.
PROGRESS_INTERVAL_S = 2.0
# Tail buffer size — we keep the most recent N lines of stdout +
# stderr so the progress event includes a "what's it doing right now"
# snippet without dragging the whole output along.
PROGRESS_TAIL_LINES = 12


def get_mcp_manager():
    from src import agent_tools

    return agent_tools.get_mcp_manager()


# Directories ignored by the code-nav tools' Python fallbacks so results aren't
# polluted by VCS internals / dependency trees / build caches. ripgrep already
# honours .gitignore; this is the parity floor for the no-rg path (and the
# explicit excludes passed to rg so it skips them even without a .gitignore).
_CODENAV_SKIP_DIRS = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        "venv",
        ".venv",
        "__pycache__",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        "dist",
        "build",
        ".next",
        ".cache",
        "site-packages",
        ".idea",
        ".tox",
    }
)
# Per-tool result caps (keep tool output cheap + model-friendly).
_CODENAV_MAX_HITS = 200
_CODENAV_MAX_LINE = 400


def _resolve_search_root(raw_path: str, workspace: Optional[str] = None) -> str:
    """Resolve + confine a code-nav path (grep/glob/ls).

    With a workspace set, the workspace folder is the root and supplied paths are
    confined inside it (same policy as read_file). Without one, an empty path
    defaults to the agent's primary root (project data dir) and a supplied path
    is confined by the global allowlist + sensitive-file policy.
    """
    raw = (raw_path or "").strip()
    if workspace:
        if not raw:
            return os.path.realpath(workspace)
        return _resolve_tool_path_in_workspace(workspace, raw)
    if not raw:
        roots = _tool_path_roots()
        return roots[0] if roots else os.path.realpath(".")
    return _resolve_tool_path(raw)


def _truncate(text: str, limit: int = MAX_OUTPUT_CHARS) -> str:
    if len(text) > limit:
        return text[:limit] + f"\n... (truncated, {len(text)} chars total)"
    return text


# ── Output of commands and scripts ──
#
# What a command prints is cut to MAX_OUTPUT_CHARS before the model reads it.
# The end is the part that matters most — the traceback, the failing test, the
# summary line, STDERR — so most of the budget goes to the end and the rest to
# the start. The complete output is kept where the model can read it again:
# as a file in the workspace's working-data folder when there is a workspace,
# else in the in-memory store behind expand_output.

OUTPUT_HEAD_CHARS = 3_000
OUTPUT_TAIL_CHARS = MAX_OUTPUT_CHARS - OUTPUT_HEAD_CHARS
# Upper bound on what is kept of one output. A runaway command can print
# gigabytes; nobody reads past this, and it has to fit in a request body.
_FULL_OUTPUT_MAX_CHARS = 2_000_000
# Same folder the query_sql spill uses: the sandbox hides it from the user's
# file list (SKIP_DIRS in sandboxd.py), so it never looks like a deliverable.
_OUTPUT_SPILL_DIR = ".talos-data"


def _keep_ends(text: str, where: str) -> str:
    """Start and end of `text` with a note in between saying what is missing
    and `where` the whole thing is."""
    omitted = len(text) - OUTPUT_HEAD_CHARS - OUTPUT_TAIL_CHARS
    note = (
        f"\n\n[... {omitted:,} of {len(text):,} characters are left out here. "
        f"{where} Do not describe the missing part before you have read it. ...]\n\n"
    )
    return text[:OUTPUT_HEAD_CHARS] + note + text[-OUTPUT_TAIL_CHARS:]


def _store_full_output(text: str, tool: str) -> str:
    """Keep `text` in the in-memory store; returns the sentence that says how
    to read it."""
    from src.context_optimizer import _store_original

    oid = _store_original(text[:_FULL_OUTPUT_MAX_CHARS], tool)
    return (
        f"The complete output is stored under id `{oid}`: call expand_output with "
        "that id and a search term or a page number."
    )


def shorten_output(text: str, tool: str = "") -> str:
    """Bound a command's output, keeping its start and its end, with the
    complete output in the in-memory store. For callers without a workspace."""
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    return _keep_ends(text, _store_full_output(text, tool))


async def shorten_output_to_workspace(
    text: str, tool: str, owner: Optional[str], session_id: Optional[str]
) -> str:
    """Like `shorten_output`, but the complete output goes to a file in the
    session's workspace, where read_file and grep reach it and it survives a
    restart. Falls back to the store when there is no workspace to write to."""
    if len(text) <= MAX_OUTPUT_CHARS:
        return text
    if session_id:
        import hashlib

        digest = hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:10]
        path = f"{_OUTPUT_SPILL_DIR}/{tool or 'output'}_{digest}.log"
        try:
            from src.sandbox_client import file_tool_in_sandbox

            written = await file_tool_in_sandbox(
                owner=owner,
                session_id=session_id,
                operation="write",
                payload={"path": path, "content": text[:_FULL_OUTPUT_MAX_CHARS]},
            )
            if written.get("exit_code") not in (0, None):
                raise RuntimeError(written.get("error") or "write failed")
            return _keep_ends(
                text,
                f"The complete output is in `{path}`: read a part of it with read_file "
                "(offset and limit) or search it with grep.",
            )
        except Exception as exc:
            logger.warning("Saving the full %s output to the workspace failed: %s", tool, exc)
    return _keep_ends(text, _store_full_output(text, tool))


logger = logging.getLogger(__name__)


async def _run_subprocess_streaming(
    proc: asyncio.subprocess.Process,
    *,
    timeout: float,
    progress_cb: Optional[Callable[[Dict], Awaitable[None]]] = None,
) -> Tuple[str, str, Optional[int], bool]:
    """Run a subprocess to completion, streaming progress.

    Reads stdout + stderr line-by-line into ring buffers so a
    periodic progress callback can emit a "tail" of recent output
    without waiting for the full result. Returns
    (full_stdout, full_stderr, return_code, timed_out).

    `timed_out=True` means the process was killed because it ran
    past `timeout` seconds. Whatever output we'd buffered up to
    that point is still returned.
    """
    started = time.time()
    stdout_full: list[str] = []
    stderr_full: list[str] = []
    tail = collections.deque(maxlen=PROGRESS_TAIL_LINES)

    async def _reader(stream, full_buf, label: str):
        if stream is None:
            return
        while True:
            line = await stream.readline()
            if not line:
                break
            decoded = line.decode("utf-8", errors="replace").rstrip("\n")
            full_buf.append(decoded)
            if label == "err":
                tail.append(f"! {decoded}")
            else:
                tail.append(decoded)

    async def _progress_emitter():
        # Skip the first push — many commands finish well under
        # PROGRESS_INTERVAL_S and a 0-second "progress" event would
        # just add UI churn.
        await asyncio.sleep(PROGRESS_INTERVAL_S)
        while True:
            if progress_cb:
                try:
                    await progress_cb(
                        {
                            "elapsed_s": round(time.time() - started, 1),
                            "tail": "\n".join(list(tail)),
                        }
                    )
                except Exception:
                    # Progress is best-effort — never let a UI hiccup
                    # break the underlying subprocess.
                    pass
            await asyncio.sleep(PROGRESS_INTERVAL_S)

    rd_out = asyncio.create_task(_reader(proc.stdout, stdout_full, "out"))
    rd_err = asyncio.create_task(_reader(proc.stderr, stderr_full, "err"))
    prog_task = asyncio.create_task(_progress_emitter()) if progress_cb else None

    timed_out = False
    try:
        # timeout <= 0 means no limit (wait_for(None) waits indefinitely).
        await asyncio.wait_for(proc.wait(), timeout=(timeout if timeout and timeout > 0 else None))
    except asyncio.TimeoutError:
        timed_out = True
        try:
            proc.kill()
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except Exception:
            pass
    except asyncio.CancelledError:
        # User hit stop / SSE stream torn down. Kill the child so it
        # doesn't keep running orphaned. Re-raise so the agent loop's
        # cancellation propagates as the user expects.
        try:
            proc.kill()
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except Exception:
            pass
        # Best-effort: stop the readers + emitter before re-raising.
        for t in (rd_out, rd_err):
            t.cancel()
        if prog_task is not None:
            prog_task.cancel()
        raise
    finally:
        if prog_task is not None and not prog_task.done():
            prog_task.cancel()
            try:
                await prog_task
            except (asyncio.CancelledError, Exception):
                pass
        # Wait for readers to finish draining the pipes.
        for t in (rd_out, rd_err):
            try:
                await asyncio.wait_for(t, timeout=1)
            except Exception:
                pass

    return (
        "\n".join(stdout_full),
        "\n".join(stderr_full),
        proc.returncode,
        timed_out,
    )


_ADMIN_TOOLS = {
    "create_skill",
    "manage_endpoints",
    "manage_mcp",
    "manage_tokens",
    "manage_settings",
}


def _owner_is_admin(owner: Optional[str]) -> bool:
    """Mirror route-level admin behavior for agent tool execution."""
    return owner_is_admin_or_single_user(owner)


# ---------------------------------------------------------------------------
# MCP-backed tool helpers
# ---------------------------------------------------------------------------

# Map legacy tool names -> (MCP server_id, MCP tool_name)
_MCP_TOOL_MAP = {
    "bash": ("bash", "bash"),
    "python": ("python", "python"),
    "read_file": ("filesystem", "read_file"),
    "write_file": ("filesystem", "write_file"),
    "generate_image": ("image_gen", "generate_image"),
}


def _parse_generate_image(content: str) -> Dict:
    lines = content.strip().split("\n")
    args = {"prompt": lines[0].strip() if lines else ""}
    for i, key in enumerate(["model", "size", "quality"], 1):
        if len(lines) > i and lines[i].strip():
            args[key] = lines[i].strip()
    return args


def _parse_write_file(content: str) -> Dict:
    lines = content.split("\n", 1)
    return {"path": lines[0].strip(), "content": lines[1] if len(lines) > 1 else ""}


_MCP_ARG_PARSERS: Dict[str, callable] = {
    "bash": lambda c: {"command": c},
    "python": lambda c: {"code": c},
    "read_file": lambda c: {"path": c.split("\n")[0].strip()},
    "write_file": _parse_write_file,
    "generate_image": _parse_generate_image,
}


def _build_mcp_args(tool: str, content: str) -> Dict:
    """Convert fenced-block text content to structured MCP arguments."""
    parser = _MCP_ARG_PARSERS.get(tool)
    return parser(content) if parser else {}


async def _call_mcp_tool(
    tool: str,
    content: str,
    progress_cb: Optional[Callable[[Dict], Awaitable[None]]] = None,
    workspace: Optional[str] = None,
    session_id: Optional[str] = None,
    owner: Optional[str] = None,
) -> Dict:
    """Route a legacy tool call through the MCP manager, with direct fallbacks."""
    if tool in {"bash", "python"}:
        sandbox = await _try_sandbox_exec(
            tool=tool,
            content=content,
            session_id=session_id,
            owner=owner,
            timeout=DEFAULT_BASH_TIMEOUT if tool == "bash" else DEFAULT_PYTHON_TIMEOUT,
        )
        if sandbox is not None:
            return sandbox

    if tool in {"read_file", "write_file"}:
        sandbox_file = await _try_sandbox_file_tool(
            tool=tool,
            content=content,
            session_id=session_id,
            owner=owner,
        )
        if sandbox_file is not None:
            return sandbox_file

    mcp = get_mcp_manager()
    if not mcp:
        return await _direct_fallback(
            tool,
            content,
            progress_cb=progress_cb,
            workspace=workspace,
            session_id=session_id,
            owner=owner,
        ) or {"error": f"MCP manager not available for tool '{tool}'", "exit_code": 1}

    server_id, tool_name = _MCP_TOOL_MAP[tool]
    qualified = f"mcp__{server_id}__{tool_name}"
    args = _build_mcp_args(tool, content)
    result = await mcp.call_tool(qualified, args)

    # If MCP server not connected, try direct fallback
    if (
        isinstance(result, dict)
        and result.get("exit_code") == 1
        and "not connected" in result.get("error", "")
    ):
        fallback = await _direct_fallback(
            tool,
            content,
            progress_cb=progress_cb,
            workspace=workspace,
            session_id=session_id,
            owner=owner,
        )
        if fallback:
            return fallback

    # generate_image runs as a text-only MCP tool, so the saved image URL never
    # reaches the agent loop's structured forwarding (which renders the image via
    # buildImageBubble on result["image_url"]). Lift it out of the tool's stdout so
    # the image renders deterministically — no dependence on the model echoing the
    # URL into its prose (which it mangles/hallucinates).
    if tool == "generate_image":
        _promote_image_fields(result)

    return result


def _promote_image_fields(result: Dict) -> None:
    """Lift the image URL (+ prompt/model/size) from a successful generate_image MCP
    text result into structured fields the agent loop already forwards to
    buildImageBubble. Only acts on a dict result with exit_code 0; matches the
    generated-image URL by pattern (absolute or relative) so it's robust to the
    result's wording."""
    if not isinstance(result, dict) or result.get("exit_code") != 0:
        return
    out = result.get("stdout") or ""
    m = re.search(r"(?:https?://[^\s)\]]+)?/api/generated-image/[A-Za-z0-9._-]+", out)
    if not m:
        return
    result["image_url"] = m.group(0).strip()
    for field, pat in (
        ("image_prompt", r"^Generated image for:\s*(.+)$"),
        ("image_model", r"^model:\s*(.+)$"),
        ("image_size", r"^size:\s*(.+)$"),
    ):
        fm = re.search(pat, out, re.M)
        if fm:
            result[field] = fm.group(1).strip()


_BG_MARKERS = {"#!bg", "#bg", "# bg", "#background", "# background", "@background", "# @background"}


def _split_bg_marker(content: str):
    """If the bash content's first non-empty line is a background marker
    (e.g. `#!bg`), return (True, command_without_marker); else (False, content)."""
    lines = content.split("\n")
    i = 0
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i < len(lines) and lines[i].strip().lower() in _BG_MARKERS:
        del lines[i]
        return True, "\n".join(lines).strip()
    return False, content


# JSON keys that mark a ```python``` block as a legitimate repair patch rather
# than a misformatted tool call. Kept next to the parser that consumes them so
# the two never drift apart — see the guard in `execute_tool_block`.
_CODE_PATCH_KEYS = frozenset({"edits"})

# Names a find/replace item may use, mapped to the sandbox's own
# ({target, replacement, allow_multiple}). The tools offer old_string /
# new_string / replace_all everywhere, the shape edit tools commonly take
# (Claude Code, Qwen Code); the other names are older Talos ones and stay
# accepted so a call in either form works.
_EDIT_ITEM_ALIASES = {
    "target": ("old_string", "target", "find"),
    "replacement": ("new_string", "replacement", "replace"),
    "allow_multiple": ("replace_all", "allow_multiple"),
}


def normalize_edit_items(edits) -> list[dict]:
    """Find/replace items in the sandbox's shape, whichever names they used."""
    out = []
    for item in edits if isinstance(edits, list) else []:
        if not isinstance(item, dict):
            continue
        norm = {k: v for k, v in item.items() if k in ("start_line", "end_line")}
        for key, names in _EDIT_ITEM_ALIASES.items():
            for name in names:
                if name in item:
                    norm[key] = item[name]
                    break
        out.append(norm)
    return out


def _parse_code_edits(content: str) -> tuple[list[dict], str]:
    """Pull a repair patch out of a python/run_cell call.

    Returns (edits, code_id). Empty edits means this is an ordinary run carrying
    a full code body.
    """
    raw = (content or "").strip()
    if not raw.startswith("{"):
        return [], ""
    try:
        args = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return [], ""
    if not isinstance(args, dict):
        return [], ""
    edits = args.get("edits")
    if not isinstance(edits, list) or not edits:
        return [], ""
    return normalize_edit_items(edits), str(args.get("code_id") or "")


def _repair_hint(tool: str, code_id: str) -> str:
    """Nudge the model to patch the failing code instead of re-emitting it.

    Without this in the observation, models default to rewriting the whole
    script — which is the single biggest latency cost of a code-writing turn.
    """
    if not code_id:
        return ""
    return (
        f"[The code you just ran is retained as {code_id}. To fix it, call `{tool}` again with "
        f'`edits`: [{{"old_string": "<exact snippet from that code>", "new_string": "<fixed>"}}] '
        f"and NO `code` field. Do not resend the whole script.]"
    )


async def _try_sandbox_exec(
    *,
    tool: str,
    content: str,
    session_id: Optional[str],
    owner: Optional[str],
    timeout: int,
) -> Optional[Dict]:
    if tool not in {"bash", "python"}:
        return None
    if tool == "bash":
        from src.tool_security import bash_policy_violation

        violation = bash_policy_violation(content)
        if violation:
            # `policy_rejected` makes the stream/persist path show the user a
            # neutral stub instead of the policy text (the full message is
            # model-facing instruction, not something to display).
            return {
                "error": violation,
                "exit_code": 1,
                "sandboxed": True,
                "policy_rejected": True,
            }
    from src.sandbox_client import exec_in_sandbox, sandbox_enabled

    # When the sandbox is OFF (dev/no-container), return None so the caller may
    # run locally. When it's ON, the sandbox is mandatory: never execute on the
    # app/host container. If there's no session to scope it to, refuse.
    if not sandbox_enabled():
        return None
    if tool == "bash":
        # Only meaningful once we know the command is headed for the sandbox,
        # which has no route to the internet. Without this the model scrapes
        # search engines with curl, watches DNS fail, and reports to the user
        # that the assistant has no internet access at all.
        from src.tool_security import network_command_redirect

        redirect = network_command_redirect(content)
        if redirect:
            return {
                "error": redirect,
                "exit_code": 1,
                "sandboxed": True,
                "policy_rejected": True,
            }
    if not session_id:
        return {
            "error": f"{tool}: no sandbox session available — refusing to run outside the sandbox.",
            "exit_code": 1,
            "sandboxed": True,
        }
    edits, code_id = _parse_code_edits(content) if tool == "python" else ([], "")
    try:
        data = await exec_in_sandbox(
            owner=owner,
            session_id=session_id,
            kind=tool,
            command=content if tool == "bash" else "",
            code="" if (tool != "python" or edits) else content,
            timeout=timeout,
            edits=edits,
            code_id=code_id,
        )
    except Exception as exc:
        logger.warning("Sandbox %s execution failed: %s", tool, exc)
        return {
            "error": f"{tool}: sandbox execution failed: {exc}",
            "exit_code": 1,
            "sandboxed": True,
        }

    stdout = str(data.get("stdout") or "").rstrip()
    stderr = str(data.get("stderr") or "").rstrip()
    rc = int(data.get("exit_code") or 0)
    if data.get("timed_out"):
        return {
            "error": f"{tool}: timed out after {timeout}s — process killed",
            "exit_code": 124,
            "stdout": shorten_output(stdout, tool),
            "stderr": shorten_output(stderr, tool),
        }
    output = stdout
    if stderr:
        output = (output + "\nSTDERR: " + stderr).strip() if output else "STDERR: " + stderr
    output = await shorten_output_to_workspace(output, tool, owner, session_id)
    result: Dict = {
        "output": output or "(no output)",
        "exit_code": rc,
        "workspace": data.get("workspace"),
        "sandboxed": True,
    }
    if rc != 0 and data.get("code_id"):
        result["code_id"] = data["code_id"]
        hint = _repair_hint(tool, str(data["code_id"]))
        result["output"] = f"{result['output'].rstrip()}\n{hint}" if hint else result["output"]
    if data.get("created_artifacts"):
        result["created_artifacts"] = data["created_artifacts"]
    # Images the run created (matplotlib plots, etc.) — forwarded so the chat can
    # show them inline. Kept under a distinct key so it isn't confused with the
    # browser tools' `images` (screenshot) shape.
    created_images = data.get("images") or []
    if created_images:
        result["created_images"] = created_images
        if data.get("image_note"):
            result["image_note"] = data["image_note"]
        # Let the model know the images were already shown to the user inline, so
        # it describes/uses them rather than trying to re-render or re-read them.
        names = ", ".join(str(im.get("name") or "image") for im in created_images)
        note_line = f"[Displayed {len(created_images)} image(s) to the user inline: {names}]"
        result["output"] = (
            note_line
            if result["output"] == "(no output)"
            else f"{result['output'].rstrip()}\n{note_line}"
        )
    return result


def _parse_sandbox_file_payload(tool: str, content: str) -> tuple[str, dict[str, Any]]:
    raw = (content or "").strip()
    if tool == "read_file":
        path, offset, limit = content.split("\n", 1)[0].strip(), 0, 0
        if raw.startswith("{"):
            try:
                args = json.loads(raw)
                path = str(args.get("path", "")).strip()
                offset = int(args.get("offset") or 0)
                limit = int(args.get("limit") or 0)
            except (json.JSONDecodeError, TypeError, ValueError):
                pass
        return "read", {"path": path, "offset": offset, "limit": limit}
    if tool == "write_file":
        lines = content.split("\n", 1)
        return "write", {"path": lines[0].strip(), "content": lines[1] if len(lines) > 1 else ""}
    if tool == "edit_file":
        try:
            args = json.loads(raw) if raw.startswith("{") else {}
        except (json.JSONDecodeError, TypeError):
            args = {}
        _edits = args.get("edits")
        return "edit", {
            "path": str(args.get("path", "")).strip(),
            "old_string": args.get("old_string", ""),
            "new_string": args.get("new_string", ""),
            "replace_all": bool(args.get("replace_all", False)),
            "edits": normalize_edit_items(_edits),
        }
    if tool == "grep":
        try:
            args = json.loads(raw) if raw.startswith("{") else {"pattern": raw}
        except json.JSONDecodeError:
            args = {"pattern": raw}
        return "grep", args
    if tool == "glob":
        try:
            args = json.loads(raw) if raw.startswith("{") else {"pattern": raw}
        except json.JSONDecodeError:
            args = {"pattern": raw}
        return "glob", args
    if tool == "ls":
        if raw.startswith("{"):
            try:
                return "ls", {"path": str(json.loads(raw).get("path", "")).strip()}
            except json.JSONDecodeError:
                pass
        return "ls", {"path": raw.split("\n", 1)[0].strip()}
    raise ValueError(f"unsupported sandbox file tool: {tool}")


_WORKSPACE_SEGMENT_RE = re.compile(r"/workspaces/[^/]+/(.+)$")


def _workspace_relative_path(path: str, *, writing: bool) -> tuple[str, Optional[str]]:
    """Map a model-written path onto the session workspace.

    Models copy absolute sandbox paths from earlier output and often get the
    workspace id wrong (".../workspaces/<old id>/output/dashboard.html"), which
    failed as "not found" and cost several rounds. Everything after
    "/workspaces/<id>/" is the workspace-relative part, so that is what we send.
    Writes to other absolute locations (/tmp, $HOME) are refused by the sandbox
    with a bare 403; say plainly what to use instead.
    """
    p = path.strip().replace("\\", "/")
    m = _WORKSPACE_SEGMENT_RE.search(p)
    if m:
        return m.group(1), None
    if writing and p.startswith("/"):
        name = p.rstrip("/").rsplit("/", 1)[-1] or "file"
        return p, (
            f"'{path}' is outside the workspace. Use a workspace-relative path "
            f"such as 'output/{name}' (files there are kept, shown in the file panel "
            "and can be edited later with edit_file)."
        )
    return p, None


async def _try_sandbox_file_tool(
    *,
    tool: str,
    content: str,
    session_id: Optional[str],
    owner: Optional[str],
) -> Optional[Dict]:
    if tool not in {"read_file", "write_file", "edit_file", "grep", "glob", "ls"}:
        return None
    from src.sandbox_client import file_tool_in_sandbox, sandbox_enabled

    # Same containment policy as _try_sandbox_exec: sandbox off → allow local;
    # sandbox on → mandatory, refuse to touch the app/host filesystem.
    if not sandbox_enabled():
        return None
    if not session_id:
        return {
            "error": f"{tool}: no sandbox session available — refusing to run outside the sandbox.",
            "exit_code": 1,
            "sandboxed": True,
        }
    try:
        operation, payload = _parse_sandbox_file_payload(tool, content)
        if payload.get("path"):
            normalized, problem = _workspace_relative_path(
                str(payload["path"]), writing=operation in ("write", "edit")
            )
            if problem:
                return {"error": f"{tool}: {problem}", "exit_code": 1, "sandboxed": True}
            payload["path"] = normalized
        data = await file_tool_in_sandbox(
            owner=owner, session_id=session_id, operation=operation, payload=payload
        )
    except Exception as exc:
        logger.warning("Sandbox %s operation failed: %s", tool, exc)
        return {
            "error": f"{tool}: sandbox operation failed: {exc}",
            "exit_code": 1,
            "sandboxed": True,
        }
    data["sandboxed"] = True
    if tool in {"write_file", "edit_file"} and data.get("exit_code") in (0, None):
        path = str(payload.get("path") or "").strip()
        if path:
            data["created_artifacts"] = [path]
    return data


async def _do_show_image(
    content: str,
    *,
    session_id: Optional[str],
    owner: Optional[str],
) -> Dict:
    """Display a workspace image to the user. Reads the file from the sandbox as
    a base64 data URL and returns it under `created_images`, which the agent loop
    forwards to the chat (inline render + lightbox + download)."""
    raw = (content or "").strip()
    path = ""
    caption = ""
    if raw.startswith("{"):
        try:
            args = json.loads(raw)
            path = str(args.get("path", "")).strip()
            caption = str(args.get("caption", "")).strip()
        except (json.JSONDecodeError, TypeError):
            path = raw.split("\n", 1)[0].strip()
    else:
        path = raw.split("\n", 1)[0].strip()
    if not path:
        return {"error": "show_image: a workspace-relative image path is required", "exit_code": 1}

    from src.sandbox_client import file_tool_in_sandbox, sandbox_enabled

    if not sandbox_enabled() or not session_id:
        return {"error": "show_image: requires the sandbox (no session available)", "exit_code": 1}
    try:
        data = await file_tool_in_sandbox(
            owner=owner,
            session_id=session_id,
            operation="image",
            payload={"path": path},
        )
    except Exception as exc:
        logger.warning("show_image sandbox read failed: %s", exc)
        return {"error": f"show_image: {exc}", "exit_code": 1}
    if (
        not isinstance(data, dict)
        or data.get("exit_code") not in (0, None)
        or not data.get("data_url")
    ):
        return {
            "error": data.get("error")
            if isinstance(data, dict)
            else "show_image: failed to read image",
            "exit_code": 1,
        }
    name = data.get("name") or path
    image = {"name": name, "data_url": data["data_url"]}
    if caption:
        image["caption"] = caption
    return {
        "created_images": [image],
        "output": f"Displayed image to the user: {name}" + (f" — {caption}" if caption else ""),
        "exit_code": 0,
    }


def view_image_available(owner: Optional[str]) -> bool:
    """Whether view_image can work: vision is on and a vision model is set."""
    try:
        from src.settings import get_setting, get_user_setting

        if not get_user_setting("vision_enabled", owner or "", True):
            return False
        model = get_user_setting("vision_model", owner or "", get_setting("vision_model", ""))
        return bool(str(model or "").strip())
    except Exception:
        return False


_VIEW_IMAGE_PROMPT = (
    "An assistant made or was given this image ({name}) and wants to check it. {question}\n"
    "Report only what is visible. Be specific about text, numbers, labels and layout, "
    "and say plainly if something is cut off, overlapping, empty or unreadable."
)
_VIEW_IMAGE_DEFAULT_QUESTION = "Describe what it shows and point out anything that looks wrong."
# The whole answer has to arrive within this time. A chart is described in
# well under a minute on an idle server; when the vision model is the chat
# model's own server and that is busy, the helper's two minutes were not enough.
_VIEW_IMAGE_TIMEOUT_S = 300
_VIEW_IMAGE_SUFFIXES = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
}


async def _do_view_image(
    content: str,
    *,
    session_id: Optional[str],
    owner: Optional[str],
) -> Dict:
    """Let the model look at a workspace image: the vision model describes the
    file and answers the model's question. The answer is text, so the chat's
    own model does not have to take images and the conversation stays text."""
    raw = (content or "").strip()
    path, question = "", ""
    if raw.startswith("{"):
        try:
            args = json.loads(raw)
            path = str(args.get("path", "")).strip()
            question = str(args.get("question", "")).strip()
        except (json.JSONDecodeError, TypeError):
            path = raw.split("\n", 1)[0].strip()
    else:
        path, _, question = raw.partition("\n")
        path, question = path.strip(), question.strip()
    if not path:
        return {"error": "view_image: a workspace-relative image path is required", "exit_code": 1}
    if not view_image_available(owner):
        return {"error": "view_image: no vision model is configured", "exit_code": 1}

    from src.sandbox_client import file_tool_in_sandbox, sandbox_enabled

    if not sandbox_enabled() or not session_id:
        return {"error": "view_image: requires the sandbox (no session available)", "exit_code": 1}
    try:
        data = await file_tool_in_sandbox(
            owner=owner,
            session_id=session_id,
            operation="image",
            payload={"path": path},
        )
    except Exception as exc:
        logger.warning("view_image sandbox read failed: %s", exc)
        return {"error": f"view_image: {exc}", "exit_code": 1}
    data_url = data.get("data_url") if isinstance(data, dict) else ""
    if not data_url or data.get("exit_code") not in (0, None):
        error = data.get("error") if isinstance(data, dict) else ""
        return {"error": error or "view_image: failed to read image", "exit_code": 1}

    import base64
    import tempfile

    header, _, encoded = str(data_url).partition(",")
    mime = header[5:].split(";", 1)[0].lower() if header.startswith("data:") else ""
    suffix = _VIEW_IMAGE_SUFFIXES.get(mime)
    if not suffix:
        return {
            "error": f"view_image: cannot look at {mime or 'this file type'}; "
            "save the image as PNG or JPEG",
            "exit_code": 1,
        }
    name = data.get("name") or path
    prompt = _VIEW_IMAGE_PROMPT.format(name=name, question=question or _VIEW_IMAGE_DEFAULT_QUESTION)
    tmp = tempfile.NamedTemporaryFile(suffix=suffix, delete=False)
    try:
        tmp.write(base64.b64decode(encoded))
        tmp.close()
        from src.document_processor import analyze_image_with_vl_result

        seen = await asyncio.to_thread(
            analyze_image_with_vl_result,
            tmp.name,
            prompt,
            owner,
            timeout=_VIEW_IMAGE_TIMEOUT_S,
            enable_thinking=False,
        )
    except Exception as exc:
        logger.warning("view_image analysis failed: %s", exc)
        return {"error": f"view_image: {exc}", "exit_code": 1}
    finally:
        try:
            tmp.close()
            os.unlink(tmp.name)
        except OSError:
            pass
    text = str((seen or {}).get("text") or "").strip()
    if not (seen or {}).get("model") or not text:
        # The helper reports its own failures as a bracketed note without a
        # model, and the reason beside it.
        why = str((seen or {}).get("error") or "").strip()
        note = text.strip("[]") or "the vision model gave no answer"
        return {
            "error": f"view_image: {note}" + (f" ({why})" if why else ""),
            "exit_code": 1,
        }
    return {"output": f"{name}, as the vision model sees it:\n{text}", "exit_code": 0}


async def _do_run_cell(
    content: str,
    *,
    session_id: Optional[str],
    owner: Optional[str],
) -> Dict:
    """Run code in the chat's persistent Python kernel (state survives between
    calls). Output + any created images are forwarded like the python tool."""
    raw = (content or "").strip()
    code = raw
    edits, code_id = _parse_code_edits(raw)
    if raw.startswith("{"):
        try:
            args = json.loads(raw)
            if isinstance(args, dict) and "code" in args:
                code = str(args.get("code") or "")
        except (json.JSONDecodeError, TypeError):
            code = raw
    if not code.strip() and not edits:
        return {"error": "run_cell: code is required", "exit_code": 1}
    from src.sandbox_client import run_cell_in_sandbox, sandbox_enabled

    if not sandbox_enabled() or not session_id:
        return {"error": "run_cell: requires the sandbox (no session available)", "exit_code": 1}
    try:
        data = await run_cell_in_sandbox(
            owner=owner,
            session_id=session_id,
            code="" if edits else code,
            timeout=0,
            edits=edits,
            code_id=code_id,
        )
    except Exception as exc:
        logger.warning("run_cell failed: %s", exc)
        return {"error": f"run_cell: {exc}", "exit_code": 1}
    stdout = str(data.get("stdout") or "").rstrip()
    stderr = str(data.get("stderr") or "").rstrip()
    rc = int(data.get("exit_code") or 0)
    output = stdout
    if stderr:
        output = (output + "\nSTDERR: " + stderr).strip() if output else "STDERR: " + stderr
    result: Dict = {
        "output": await shorten_output_to_workspace(
            output or "(no output)", "run_cell", owner, session_id
        ),
        "exit_code": rc,
        "sandboxed": True,
    }
    if rc != 0 and data.get("code_id"):
        result["code_id"] = data["code_id"]
        hint = _repair_hint("run_cell", str(data["code_id"]))
        result["output"] = f"{result['output'].rstrip()}\n{hint}" if hint else result["output"]
    if data.get("created_artifacts"):
        result["created_artifacts"] = data["created_artifacts"]
    imgs = data.get("images") or []
    if imgs:
        result["created_images"] = imgs
        if data.get("image_note"):
            result["image_note"] = data["image_note"]
    return result


async def _direct_fallback(
    tool: str,
    content: str,
    progress_cb: Optional[Callable[[Dict], Awaitable[None]]] = None,
    workspace: Optional[str] = None,
    session_id: Optional[str] = None,
    owner: Optional[str] = None,
) -> Optional[Dict]:
    """In-process execution path for the eight tools that used to live as
    stdio MCP servers under mcp_servers/. Those servers were deleted in
    favor of native execution; this function is now the canonical path,
    not a fallback. The name is kept for backwards compat with callers.

    `progress_cb` is called periodically while bash/python subprocesses
    are still running, with `{elapsed_s, tail}` payloads. Other tools
    ignore it.
    """
    import json as _json

    # Inherit env + force a sane terminal so subprocesses that touch
    # terminfo (anything calling `clear`, `tput`, `os.system("clear")`,
    # or scripts that probe $TERM) don't spam "TERM environment variable
    # not set" errors. The agent's bash/python tool calls run with PIPE
    # stdin/stdout (no real TTY), so curses/termios still won't work —
    # but at least non-interactive code with incidental TERM lookups
    # stops failing. COLUMNS/LINES give terminal-width-aware tools (less,
    # rich, etc.) reasonable defaults instead of 0×0.
    _subproc_env = {
        **os.environ,
        "TERM": "xterm-256color",
        "COLUMNS": "120",
        "LINES": "40",
        "HOME": _AGENT_WORKDIR,
    }

    try:
        if tool == "bash":
            sandbox_result = await _try_sandbox_exec(
                tool="bash",
                content=content,
                session_id=session_id,
                owner=owner,
                timeout=DEFAULT_BASH_TIMEOUT,
            )
            if sandbox_result is not None:
                return sandbox_result
            proc = await asyncio.create_subprocess_shell(
                content,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=_subproc_env,
                cwd=workspace or _AGENT_WORKDIR,
            )
            stdout, stderr, rc, timed_out = await _run_subprocess_streaming(
                proc,
                timeout=DEFAULT_BASH_TIMEOUT,
                progress_cb=progress_cb,
            )
            if timed_out:
                return {
                    "error": f"bash: timed out after {DEFAULT_BASH_TIMEOUT}s — process killed",
                    "exit_code": 124,
                    "stdout": shorten_output(stdout, tool),
                    "stderr": shorten_output(stderr, tool),
                }
            output = stdout.rstrip()
            err = stderr.rstrip()
            if err:
                output = (output + "\nSTDERR: " + err).strip() if output else "STDERR: " + err
            output = shorten_output(output, tool)
            return {"output": output or "(no output)", "exit_code": rc or 0}

        if tool == "python":
            sandbox_result = await _try_sandbox_exec(
                tool="python",
                content=content,
                session_id=session_id,
                owner=owner,
                timeout=DEFAULT_PYTHON_TIMEOUT,
            )
            if sandbox_result is not None:
                return sandbox_result
            # Sandbox off (dev): there is no retained cell to patch, so an
            # `edits` payload would otherwise be executed as code and die on a
            # SyntaxError that tells the model nothing.
            if _parse_code_edits(content)[0]:
                return {
                    "error": (
                        "python: `edits` needs the retained cell from a previous "
                        "sandboxed run, which isn't available here. Send the full "
                        "corrected code instead."
                    ),
                    "exit_code": 1,
                }
            # Run user code in a subprocess so an infinite loop or crash
            # can't take the whole server down. -I = isolated mode (skip
            # user site, no PYTHONPATH inheritance) for hygiene.
            proc = await asyncio.create_subprocess_exec(
                # Use the running interpreter — there is no `python3.exe` on
                # Windows, which made the agent's `python` tool fail there.
                (sys.executable or "python"),
                "-I",
                "-c",
                content,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=_subproc_env,
                cwd=workspace or _AGENT_WORKDIR,
            )
            stdout, stderr, rc, timed_out = await _run_subprocess_streaming(
                proc,
                timeout=DEFAULT_PYTHON_TIMEOUT,
                progress_cb=progress_cb,
            )
            if timed_out:
                return {
                    "error": f"python: timed out after {DEFAULT_PYTHON_TIMEOUT}s — process killed",
                    "exit_code": 124,
                    "stdout": shorten_output(stdout, tool),
                    "stderr": shorten_output(stderr, tool),
                }
            output = stdout.rstrip()
            err = stderr.rstrip()
            if err:
                output = (output + "\nSTDERR: " + err).strip() if output else "STDERR: " + err
            output = shorten_output(output, tool)
            return {"output": output or "(no output)", "exit_code": rc or 0}

        if tool in {"read_file", "write_file", "grep", "glob", "ls"}:
            sandbox_result = await _try_sandbox_file_tool(
                tool=tool,
                content=content,
                session_id=session_id,
                owner=owner,
            )
            if sandbox_result is not None:
                return sandbox_result

        if tool == "read_file":
            # Args: plain path on line 1 (back-compat) OR JSON
            # {path, offset?, limit?} where offset/limit are a 1-based line range.
            raw_path, offset, limit = content.split("\n", 1)[0].strip(), 0, 0
            _stripped = content.strip()
            if _stripped.startswith("{"):
                try:
                    _a = _json.loads(_stripped)
                    raw_path = str(_a.get("path", "")).strip()
                    offset = int(_a.get("offset") or 0)
                    limit = int(_a.get("limit") or 0)
                except (_json.JSONDecodeError, TypeError, ValueError):
                    pass
            try:
                path = (
                    _resolve_tool_path_in_workspace(workspace, raw_path)
                    if workspace
                    else _resolve_tool_path(raw_path)
                )
            except ValueError as e:
                return {"error": f"read_file: {e}", "exit_code": 1}
            try:
                # Run blocking read in a thread to keep the loop responsive.
                def _read():
                    if offset > 0 or limit > 0:
                        # Line-range read: slice [offset, offset+limit).
                        start = max(offset, 1)
                        out, n, budget = [], 0, MAX_READ_CHARS
                        with open(path, "r", encoding="utf-8", errors="replace") as f:
                            for i, line in enumerate(f, 1):
                                if i < start:
                                    continue
                                if limit > 0 and n >= limit:
                                    break
                                out.append(line)
                                n += 1
                                budget -= len(line)
                                if budget <= 0:
                                    out.append(f"\n... [truncated at {MAX_READ_CHARS} chars]")
                                    break
                        return "".join(out)
                    with open(path, "r", encoding="utf-8", errors="replace") as f:
                        return f.read(MAX_READ_CHARS + 1)

                data = await asyncio.to_thread(_read)
            except FileNotFoundError:
                return {"error": f"read_file: {path}: not found", "exit_code": 1}
            except PermissionError:
                return {"error": f"read_file: {path}: permission denied", "exit_code": 1}
            except IsADirectoryError:
                return {"error": f"read_file: {path}: is a directory (use ls)", "exit_code": 1}
            except OSError as e:
                return {"error": f"read_file: {path}: {e}", "exit_code": 1}
            if not (offset > 0 or limit > 0) and len(data) > MAX_READ_CHARS:
                data = data[:MAX_READ_CHARS] + f"\n... [truncated at {MAX_READ_CHARS} chars]"
            return {"output": data, "exit_code": 0}

        if tool == "write_file":
            lines = content.split("\n", 1)
            raw_path = lines[0].strip()
            body = lines[1] if len(lines) > 1 else ""
            try:
                path = (
                    _resolve_tool_path_in_workspace(workspace, raw_path)
                    if workspace
                    else _resolve_tool_path(raw_path)
                )
            except ValueError as e:
                return {"error": f"write_file: {e}", "exit_code": 1}
            try:

                def _write():
                    # Capture prior content (best-effort, text) so we can show a
                    # before/after diff. Missing/binary file → treat as empty.
                    old = ""
                    try:
                        with open(path, "r", encoding="utf-8") as f:
                            old = f.read()
                    except (FileNotFoundError, IsADirectoryError, UnicodeDecodeError, OSError):
                        old = ""
                    d = os.path.dirname(path)
                    if d:
                        os.makedirs(d, exist_ok=True)
                    with open(path, "w", encoding="utf-8") as f:
                        f.write(body)
                    return old, len(body)

                old_content, size = await asyncio.to_thread(_write)
            except PermissionError:
                return {"error": f"write_file: {path}: permission denied", "exit_code": 1}
            except OSError as e:
                return {"error": f"write_file: {path}: {e}", "exit_code": 1}
            diff = _unified_diff(old_content, body, path)
            result = {"output": f"Wrote {size} bytes to {path}", "exit_code": 0}
            if diff:
                result["diff"] = diff
            return result

        if tool == "grep":
            # Args (JSON): {pattern, path?, glob?, ignore_case?, max_results?}.
            # Bare string → treated as the pattern.
            args: Dict[str, Any] = {}
            _s = (content or "").strip()
            if _s.startswith("{"):
                try:
                    args = _json.loads(_s)
                except _json.JSONDecodeError:
                    args = {}
            else:
                args = {"pattern": _s}
            pattern = str(args.get("pattern", "")).strip()
            if not pattern:
                return {"error": "grep: pattern is required", "exit_code": 1}
            ignore_case = bool(args.get("ignore_case"))
            glob_pat = str(args.get("glob", "") or "").strip()
            try:
                max_hits = int(args.get("max_results") or _CODENAV_MAX_HITS)
            except (TypeError, ValueError):
                max_hits = _CODENAV_MAX_HITS
            max_hits = max(1, min(max_hits, _CODENAV_MAX_HITS))
            try:
                root = _resolve_search_root(str(args.get("path", "")), workspace)
            except ValueError as e:
                return {"error": f"grep: {e}", "exit_code": 1}

            def _grep():
                import re as _re
                import shutil

                rg = shutil.which("rg")
                if rg:
                    cmd = [
                        rg,
                        "--line-number",
                        "--no-heading",
                        "--color=never",
                        "--max-count",
                        str(max_hits),
                    ]
                    if ignore_case:
                        cmd.append("--ignore-case")
                    if glob_pat:
                        cmd += ["--glob", glob_pat]
                    # Exclude junk dirs even when the tree has no .gitignore, so
                    # results match the Python fallback's skip set.
                    for _d in _CODENAV_SKIP_DIRS:
                        cmd += ["--glob", f"!**/{_d}/**"]
                    cmd += ["--regexp", pattern, root]
                    try:
                        import subprocess

                        p = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
                        lines = [ln for ln in (p.stdout or "").splitlines() if ln][:max_hits]
                        return lines, None
                    except subprocess.TimeoutExpired:
                        return None, "grep: timed out"
                    except Exception as _e:
                        return None, f"grep: {_e}"
                # Python fallback (no ripgrep): walk + regex.
                try:
                    rx = _re.compile(pattern, _re.IGNORECASE if ignore_case else 0)
                except _re.error as _e:
                    return None, f"grep: bad pattern: {_e}"
                import fnmatch

                hits = []
                if os.path.isfile(root):
                    file_iter = [root]
                else:
                    file_iter = []
                    for dp, dns, fns in os.walk(root):
                        dns[:] = [d for d in dns if d not in _CODENAV_SKIP_DIRS]
                        for fn in fns:
                            if glob_pat and not fnmatch.fnmatch(fn, glob_pat):
                                continue
                            file_iter.append(os.path.join(dp, fn))
                for fp in file_iter:
                    if len(hits) >= max_hits:
                        break
                    try:
                        with open(fp, "r", encoding="utf-8", errors="strict") as f:
                            for i, line in enumerate(f, 1):
                                if rx.search(line):
                                    hits.append(f"{fp}:{i}:{line.rstrip()[:_CODENAV_MAX_LINE]}")
                                    if len(hits) >= max_hits:
                                        break
                    except (UnicodeDecodeError, OSError):
                        continue  # skip binary / unreadable
                return hits, None

            lines, err = await asyncio.to_thread(_grep)
            if err:
                return {"error": err, "exit_code": 1}
            if not lines:
                return {"output": f"No matches for {pattern!r} under {root}", "exit_code": 0}
            out = "\n".join(ln[:_CODENAV_MAX_LINE] for ln in lines)
            if len(lines) >= max_hits:
                out += f"\n... [capped at {max_hits} matches]"
            return {"output": _truncate(out), "exit_code": 0}

        if tool == "glob":
            args = {}
            _s = (content or "").strip()
            if _s.startswith("{"):
                try:
                    args = _json.loads(_s)
                except _json.JSONDecodeError:
                    args = {}
            else:
                args = {"pattern": _s}
            pattern = str(args.get("pattern", "")).strip()
            if not pattern:
                return {"error": "glob: pattern is required", "exit_code": 1}
            try:
                root = _resolve_search_root(str(args.get("path", "")), workspace)
            except ValueError as e:
                return {"error": f"glob: {e}", "exit_code": 1}

            def _glob():
                from pathlib import Path

                base = Path(root)
                if not base.is_dir():
                    return None, f"glob: {root}: not a directory"
                matched = []
                try:
                    for p in base.rglob(pattern):
                        if set(p.relative_to(base).parts) & _CODENAV_SKIP_DIRS:
                            continue
                        try:
                            mtime = p.stat().st_mtime
                        except OSError:
                            mtime = 0
                        matched.append((mtime, str(p)))
                        if len(matched) > _CODENAV_MAX_HITS * 5:
                            break
                except (OSError, ValueError) as _e:
                    return None, f"glob: {_e}"
                matched.sort(key=lambda t: t[0], reverse=True)  # newest first
                return [pth for _, pth in matched[:_CODENAV_MAX_HITS]], None

            paths, err = await asyncio.to_thread(_glob)
            if err:
                return {"error": err, "exit_code": 1}
            if not paths:
                return {"output": f"No files matching {pattern!r} under {root}", "exit_code": 0}
            out = "\n".join(paths)
            if len(paths) >= _CODENAV_MAX_HITS:
                out += f"\n... [capped at {_CODENAV_MAX_HITS} files]"
            return {"output": _truncate(out), "exit_code": 0}

        if tool == "ls":
            raw_path = ""
            _s = (content or "").strip()
            if _s.startswith("{"):
                try:
                    raw_path = str(_json.loads(_s).get("path", "")).strip()
                except _json.JSONDecodeError:
                    raw_path = ""
            else:
                raw_path = _s.split("\n", 1)[0].strip()
            try:
                root = _resolve_search_root(raw_path, workspace)
            except ValueError as e:
                return {"error": f"ls: {e}", "exit_code": 1}

            def _ls():
                if not os.path.isdir(root):
                    return None, f"ls: {root}: not a directory"
                rows = []
                try:
                    with os.scandir(root) as it:
                        for entry in it:
                            if entry.name.startswith("."):
                                continue
                            try:
                                is_dir = entry.is_dir(follow_symlinks=False)
                                size = (
                                    entry.stat(follow_symlinks=False).st_size if not is_dir else 0
                                )
                            except OSError:
                                continue
                            rows.append((is_dir, entry.name, size))
                except (PermissionError, OSError) as _e:
                    return None, f"ls: {_e}"
                rows.sort(key=lambda r: (not r[0], r[1].lower()))  # dirs first, then name
                lines = [f"{root}:"]
                for is_dir, name, size in rows[:_CODENAV_MAX_HITS]:
                    lines.append(f"  {name}/" if is_dir else f"  {name}  ({size} B)")
                if len(rows) > _CODENAV_MAX_HITS:
                    lines.append(f"  ... [{len(rows) - _CODENAV_MAX_HITS} more]")
                if not rows:
                    lines.append("  (empty)")
                return "\n".join(lines), None

            out, err = await asyncio.to_thread(_ls)
            if err:
                return {"error": err, "exit_code": 1}
            return {"output": _truncate(out), "exit_code": 0}

        # generate_image still lives as an MCP server
        # (mcp_servers/image_gen_server.py); the MCP path above handles it.
    except Exception as e:
        return {"error": f"{tool}: {e}", "exit_code": 1}

    return None


# ---------------------------------------------------------------------------
# Dispatcher
# ---------------------------------------------------------------------------

# What a call of a tool gets that is off for this turn. It used to read "Tool
# 'x' is disabled by user", which was often untrue (a tool is also off by mode,
# by an admin's setting or for a helper agent) and said nothing about how to go
# on.
TOOL_NOT_AVAILABLE = (
    "`{tool}` is not available in this turn, so do not call it again. Carry on with "
    "the tools you have; if the answer lacks something because of it, say so in one "
    "sentence."
)


def _script_view(result: Dict) -> Tuple[bool, str, Any]:
    """A tool result as a tool script sees it: (ok, text, structured data).

    The text is what the tool said, without the markdown frame the model gets
    around it. The data is the tool's `data` field, or the rows of a result
    table as a list of {column: value} dicts.
    """
    ok = result.get("exit_code") in (0, None) and not result.get("error")
    if not ok:
        return False, str(result.get("error") or result.get("output") or "The call failed."), None
    text = next(
        (str(result[k]) for k in ("output", "results", "content", "response") if result.get(k)),
        "",
    )
    data = result.get("data")
    table = (
        (result.get("widget") or {}).get("data") if isinstance(result.get("widget"), dict) else None
    )
    if data is None and isinstance(table, dict) and isinstance(table.get("rows"), list):
        columns = [str(c) for c in table.get("columns") or []]
        data = [dict(zip(columns, row)) for row in table["rows"] if isinstance(row, list)]
    return True, text, data


async def _run_tool_script(
    content: str,
    *,
    session_id: Optional[str],
    disabled_tools: Optional[set],
    owner: Optional[str],
    public_tool_exceptions: Optional[set],
    workspace: Optional[str],
) -> Tuple[str, Dict]:
    """`run_tool_script`: a Python script that calls tools itself (see
    src/tool_script.py). The script runs where the `python` tool runs; each of
    its tool calls goes through execute_tool_block like any other call, so the
    same switches and privileges apply."""
    from src import tool_script
    from src.tool_schemas import native_call_to_tool_block

    try:
        args = json.loads(content) if (content or "").strip().startswith("{") else {}
    except (json.JSONDecodeError, TypeError):
        args = {}
    code = str(args.get("code") or "") if isinstance(args, dict) else ""
    label = str(args.get("description") or "").strip()[:80] if isinstance(args, dict) else ""
    desc = f"run_tool_script: {label}" if label else "run_tool_script"
    allowed = [n for n in tool_script.SCRIPT_TOOLS if n not in (disabled_tools or set())]

    from src.sandbox_client import exec_in_sandbox, file_tool_in_sandbox, sandbox_enabled

    sandboxed = sandbox_enabled()
    if sandboxed and not session_id:
        return desc, {"error": "run_tool_script: requires a chat workspace.", "exit_code": 1}
    local_dir = workspace or _AGENT_WORKDIR

    async def run_python(source: str) -> Tuple[str, str, int]:
        if sandboxed:
            data = await exec_in_sandbox(
                owner=owner, session_id=session_id, kind="python", code=source, timeout=0
            )
            return (
                str(data.get("stdout") or ""),
                str(data.get("stderr") or ""),
                int(data.get("exit_code") or 0),
            )
        # No sandbox (development): the same local interpreter the `python`
        # tool falls back to.
        proc = await asyncio.create_subprocess_exec(
            (sys.executable or "python"),
            "-I",
            "-c",
            source,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=local_dir,
        )
        out, err = await proc.communicate()
        return out.decode("utf-8", "replace"), err.decode("utf-8", "replace"), proc.returncode or 0

    async def write_file(path: str, text: str) -> None:
        if sandboxed:
            written = await file_tool_in_sandbox(
                owner=owner,
                session_id=session_id,
                operation="write",
                payload={"path": path, "content": text},
            )
            if written.get("exit_code") not in (0, None):
                raise RuntimeError(written.get("error") or "write failed")
            return
        target = os.path.join(local_dir, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8") as fh:
            fh.write(text)

    async def call_tool(name: str, call_args: Dict[str, Any]) -> Tuple[bool, str, Any]:
        block = native_call_to_tool_block(name, json.dumps(call_args, default=str))
        _desc, result = await execute_tool_block(
            block,
            session_id=session_id,
            disabled_tools=disabled_tools,
            owner=owner,
            public_tool_exceptions=public_tool_exceptions,
            workspace=workspace,
        )
        return _script_view(result)

    try:
        result = await tool_script.run_script(
            code,
            allowed=allowed,
            run_python=run_python,
            write_file=write_file,
            call_tool=call_tool,
            max_calls=tool_script.max_calls_setting(),
        )
    except Exception as exc:
        logger.warning("run_tool_script failed: %s", exc)
        return desc, {"error": f"run_tool_script: {exc}", "exit_code": 1}
    if result.get("output"):
        result["output"] = await shorten_output_to_workspace(
            result["output"], "run_tool_script", owner, session_id if sandboxed else None
        )
    return desc, result


async def execute_tool_block(
    block: Any,
    session_id: Optional[str] = None,
    disabled_tools: Optional[set] = None,
    owner: Optional[str] = None,
    public_tool_exceptions: Optional[set] = None,
    progress_cb: Optional[Callable[[Dict], Awaitable[None]]] = None,
    workspace: Optional[str] = None,
) -> Tuple[str, Dict]:
    """Execute a single tool block. Returns (description, result_dict).

    `progress_cb` is forwarded to long-running subprocess tools
    (bash, python) so the agent loop can emit `tool_progress` SSE
    events while the command is in flight. Ignored by other tools.
    """
    from src.tool_implementations import (
        do_api_call,
        do_create_document,
        do_edit_document,
        do_manage_documents,
        do_manage_endpoints,
        do_manage_mcp,
        do_manage_settings,
        do_manage_skills,
        do_manage_tokens,
        do_query_sql,
        do_search_chats,
        do_search_knowledge,
        do_suggest_document,
        do_update_document,
        do_vault_get,
        do_vault_search,
        do_vault_unlock,
    )

    tool = block.tool_type
    content = block.content

    # A call that was rejected before it got here (unknown tool, unusable or
    # cut-off arguments): its error is the result, nothing is run.
    rejected = getattr(block, "error", None)
    if rejected:
        if getattr(block, "skipped", False):
            return f"{tool}: not run", {"output": rejected, "exit_code": None}
        return f"{tool}: not run", {"error": rejected, "exit_code": 1}

    # Misformatted tool call detection: model put JSON inside ```python``` (or
    # similar) without naming the tool. Common with MiniMax-style outputs.
    # Return a helpful error so the model retries with the correct format.
    if (
        tool in ("python", "json", "xml")
        and content.strip().startswith("{")
        and content.strip().endswith("}")
    ):
        try:
            import json as _json

            parsed = _json.loads(content.strip())
            # `{"edits": [...]}` in a ```python``` block is NOT misformatted —
            # it is the repair patch format `_repair_hint` explicitly asks for
            # after a failed run. Blocking it here made that hint a dead end:
            # the model patches, gets told the patch is not a tool call, and
            # burns the rest of the round budget rewriting whole scripts.
            if isinstance(parsed, dict) and (
                tool != "python" or not (_CODE_PATCH_KEYS & parsed.keys())
            ):
                desc = f"{tool}: misformatted tool call"
                result = {
                    "error": (
                        f"You wrote a JSON object inside a ```{tool}``` block, but that's not a tool call.\n"
                        "To call a tool, use the tool name as the fence tag, e.g.\n"
                        "```edit_file\n"
                        '{"path": "...", "old_string": "...", "new_string": "..."}\n'
                        "```\n"
                        "or\n"
                        "```grep\n"
                        '{"pattern": "..."}\n'
                        "```"
                    ),
                    "exit_code": 1,
                }
                return desc, result
        except (ValueError, TypeError):
            pass

    # Reject tools that the user has disabled for this request
    if disabled_tools and tool in disabled_tools:
        desc = f"{tool}: BLOCKED"
        result = {"error": TOOL_NOT_AVAILABLE.format(tool=tool), "exit_code": 1}
        logger.info(f"Tool not available in this turn: {tool}")
        return desc, result

    if tool in _ADMIN_TOOLS and not _owner_is_admin(owner):
        desc = f"{tool}: BLOCKED"
        result = {"error": f"Tool '{tool}' requires an admin user.", "exit_code": 1}
        logger.warning("Admin tool blocked for non-admin owner=%r tool=%s", owner, tool)
        return desc, result

    if is_tool_blocked_for_owner(tool, owner) and (
        not isinstance(tool, str) or tool not in (public_tool_exceptions or set())
    ):
        desc = f"{tool}: BLOCKED"
        result = {
            "error": (
                f"Tool '{tool}' is not enabled for this account. "
                "Ask an admin to grant the matching permission in Settings → Users."
            ),
            "exit_code": 1,
        }
        logger.warning("Tool privilege policy blocked owner=%r tool=%s", owner, tool)
        return desc, result

    # ask_user: the agent poses a multiple-choice question to the user to get a
    # decision/clarification. This is a pure UI-control marker — no subprocess,
    # no filesystem. It returns an `ask_user` payload that the agent loop turns
    # into an `ask_user` SSE event and then ENDS the turn, so the chat waits for
    # the user's selection (their choice arrives as the next message).
    if tool == "ask_user":
        import json as _json

        raw = (content or "").strip()
        try:
            parsed = _json.loads(raw) if raw else {}
        except (ValueError, TypeError):
            parsed = {}

        def _one(q) -> dict | None:
            """Normalise one question; None when it has no text."""
            if not isinstance(q, dict):
                return None
            text = str(q.get("question", "")).strip()
            if not text:
                return None
            opts = []
            for opt in q.get("options") or []:
                if isinstance(opt, dict):
                    label = str(opt.get("label", "")).strip()
                    descr = str(opt.get("description", "")).strip()
                elif isinstance(opt, str):
                    label, descr = opt.strip(), ""
                else:
                    continue
                if label:
                    opts.append({"label": label, "description": descr})
            return {
                "question": text,
                "header": str(q.get("header", "")).strip()[:24],
                "options": opts[:6],  # keep the choice list sane
                "multi": bool(q.get("multi") or q.get("multiSelect")),
            }

        # Two call shapes: a single question at the top level (the original
        # form), or `questions` — up to 4 asked together and paged through in
        # one card. Both normalise to the list.
        if isinstance(parsed, dict) and isinstance(parsed.get("questions"), list):
            questions = [q for q in map(_one, parsed["questions"]) if q][:4]
        elif isinstance(parsed, dict):
            questions = [q for q in [_one(parsed)] if q]
        else:
            questions = [q for q in [_one({"question": raw})] if q]
        # Each question is either open (no options -> free-text answer) or a
        # choice between at least 2 options. Exactly one option is ambiguous.
        if not questions or any(len(q["options"]) == 1 for q in questions):
            return "ask_user: invalid", {
                "error": (
                    "ask_user needs a non-empty `question` (or a `questions` list of them). "
                    "Each question either omits `options` for an open question (the user types "
                    "a free-text answer) or provides at least 2 `options` (each an object with "
                    "a `label`, optional `description`)."
                ),
                "exit_code": 1,
            }
        desc = f"ask_user: {questions[0]['question'][:80]}"
        lines = []
        for q in questions:
            lines.append(f"Asked the user: {q['question']}")
            if q["options"]:
                lines.append("Options: " + ", ".join(o["label"] for o in q["options"]))
        lines.append("Awaiting their answer.")
        first = questions[0]
        result = {
            # Top-level question/options/multi mirror the first question so older
            # clients that only know the single-question shape keep working.
            "ask_user": {
                "question": first["question"],
                "options": first["options"],
                "multi": first["multi"],
                "questions": questions,
            },
            "output": "\n".join(lines),
            "exit_code": 0,
        }
        logger.info("Tool executed: %s (%d questions)", desc, len(questions))
        return desc, result

    # present_files: the agent names the turn's deliverable(s). Pure UI marker —
    # the paths ride on the tool event (live and in saved history), and the
    # frontend turns each into an output card. Nothing is checked on disk: the
    # card matches against the chat's artifact list, and a path that matches
    # nothing simply shows no card.
    if tool == "present_files":
        import json as _json

        raw = (content or "").strip()
        try:
            parsed = _json.loads(raw) if raw else {}
        except (ValueError, TypeError):
            parsed = {}
        if isinstance(parsed, dict):
            items = parsed.get("files") or parsed.get("paths") or parsed.get("file") or []
        elif isinstance(parsed, list):
            items = parsed
        else:
            items = [line for line in raw.splitlines()]
        if isinstance(items, str):
            items = [items]
        files: list[str] = []
        for item in items:
            path = str(item or "").strip().replace("\\", "/")
            while path.startswith("./"):
                path = path[2:]
            for prefix in ("/workspace/", "workspace/"):
                if path.startswith(prefix):
                    path = path[len(prefix) :]
            if path and path not in files:
                files.append(path)
        files = files[:8]
        if not files:
            return "present_files: invalid", {
                "error": "present_files needs `files`: a non-empty list of workspace paths (or document:<id> / generated-image:<id>).",
                "exit_code": 1,
            }
        desc = f"present_files: {', '.join(files)[:120]}"
        result = {
            "presented_files": files,
            "output": "Shown to the user: " + ", ".join(files),
            "exit_code": 0,
        }
        logger.info("Tool executed: %s", desc)
        return desc, result

    if tool == "run_tool_script":
        return await _run_tool_script(
            content,
            session_id=session_id,
            disabled_tools=disabled_tools,
            owner=owner,
            public_tool_exceptions=public_tool_exceptions,
            workspace=workspace,
        )

    if tool == "update_goal":
        # The model ends the chat's goal: complete with evidence, or blocked
        # with the obstacle. The rules live in src/goals.py; the result tells
        # the model to write the closing message.
        from src import goals

        try:
            args = json.loads(content) if (content or "").strip().startswith("{") else {}
        except (json.JSONDecodeError, TypeError):
            args = {}
        if not session_id:
            return "update_goal", {"error": "There is no running goal here.", "exit_code": 1}
        result = goals.report(
            session_id,
            str(args.get("action") or ""),
            evidence=str(args.get("evidence") or ""),
            reason=str(args.get("blocked_reason") or args.get("reason") or ""),
        )
        return f"update_goal: {args.get('action') or '?'}", result

    if tool == "update_plan":
        import json as _json

        raw = (content or "").strip()
        plan = ""
        try:
            parsed = _json.loads(raw) if raw else {}
        except (ValueError, TypeError):
            parsed = {}
        if isinstance(parsed, dict) and parsed.get("plan"):
            plan = str(parsed.get("plan", "")).strip()
        else:
            plan = raw
        if not plan:
            return "update_plan: invalid", {
                "error": "update_plan needs a non-empty `plan` (the full updated checklist as markdown).",
                "exit_code": 1,
            }
        plan = plan[:8192]
        done = plan.count("- [x]") + plan.count("- [X]")
        total = done + plan.count("- [ ]")
        desc = f"update_plan: {done}/{total} done" if total else "update_plan"
        result = {
            "plan_update": {"plan": plan},
            "output": f"Plan updated ({done}/{total} steps complete)."
            if total
            else "Plan updated.",
            "exit_code": 0,
        }
        logger.info("Tool executed: %s", desc)
        return desc, result

    # Background execution: a `bash` block whose first line is the `#!bg`
    # marker runs DETACHED — returns a job id immediately so the chat stream
    # isn't held open for a multi-minute install/ffmpeg/download. The always-on
    # monitor re-invokes the agent with the full output when the job finishes.
    if tool == "bash" and session_id:
        _is_bg, _bg_cmd = _split_bg_marker(content)
        if _is_bg and _bg_cmd:
            from src.sandbox_client import sandbox_enabled

            short = _bg_cmd.strip().split(chr(10))[0][:80]
            if sandbox_enabled():
                # Containment: the local detached path (bg_jobs) runs on the
                # app/host container, which would escape the sandbox. Since
                # sandbox exec now has NO timeout, run the command in the
                # sandbox in the foreground instead — nothing executes outside
                # the sandbox. The chat waits for it (progress still streams).
                desc = f"bash (sandbox): {short}"
                result = await _try_sandbox_exec(
                    tool="bash",
                    content=_bg_cmd,
                    session_id=session_id,
                    owner=owner,
                    timeout=DEFAULT_BASH_TIMEOUT,
                ) or {"error": "bash: sandbox unavailable", "exit_code": 1, "sandboxed": True}
                logger.info("Tool executed: %s (in-sandbox, bg marker ignored)", desc)
                return desc, result
            # Sandbox OFF (dev only): keep the legacy local detached job.
            from src.tool_security import bash_policy_violation

            violation = bash_policy_violation(_bg_cmd)
            if violation:
                return f"bash (background): {short}", {
                    "error": violation,
                    "exit_code": 1,
                    "policy_rejected": True,
                }
            from src import bg_jobs

            rec = bg_jobs.launch(_bg_cmd, session_id=session_id, cwd=workspace or _AGENT_WORKDIR)
            desc = f"bash (background): {short}"
            result = {
                "output": (
                    f"Started background job `{rec['id']}`. It is running detached — "
                    f"do NOT wait for it or poll it. You will be automatically re-invoked "
                    f"with its full output when it finishes. Continue with other work, or "
                    f"end your turn now and resume when the result arrives."
                ),
                "exit_code": 0,
                "bg_job_id": rec["id"],
            }
            logger.info(f"Tool executed: {desc} -> bg job {rec['id']}")
            return desc, result

    # Route MCP-extracted tools through the MCP manager. Forward
    # the progress callback so long-running subprocess tools
    # (bash, python) can stream `tool_progress` events to the UI.
    if tool in _MCP_TOOL_MAP:
        first_line = content.split(chr(10))[0][:80]
        desc = f"{tool}: {first_line}"
        result = await _call_mcp_tool(
            tool,
            content,
            progress_cb=progress_cb,
            workspace=workspace,
            session_id=session_id,
            owner=owner,
        )
    elif tool in ("grep", "glob", "ls"):
        # Code-navigation tools — no MCP server; run the direct implementation.
        # Confined to the workspace when one is set (same policy as read_file).
        first_line = content.split(chr(10))[0][:80]
        desc = f"{tool}: {first_line}"
        result = await _direct_fallback(
            tool,
            content,
            progress_cb=progress_cb,
            workspace=workspace,
            session_id=session_id,
            owner=owner,
        ) or {"error": f"{tool}: execution failed", "exit_code": 1}
    elif tool == "create_document":
        title = content.split("\n")[0].strip()[:60]
        desc = f"create_document: {title}"
        result = await do_create_document(content, session_id=session_id, owner=owner)
    elif tool == "update_document":
        desc = f"update_document: {content.split(chr(10))[0][:60]}"
        result = await do_update_document(content, owner=owner)
    elif tool == "edit_document":
        result = await do_edit_document(content, owner=owner)
        desc = f"edit_document: {result.get('title', '')}"
    elif tool == "suggest_document":
        result = await do_suggest_document(content, owner=owner)
        desc = f"suggest_document: {result.get('count', 0)} suggestions"
    elif tool == "search_chats":
        query = content.split("\n")[0].strip()
        desc = f"search_chats: {query[:80]}"
        result = await do_search_chats(query, owner=owner)
    elif tool in (
        "create_session",
        "list_sessions",
        "send_to_session",
        "manage_session",
        "list_models",
    ):
        from src.ai_interaction import dispatch_ai_tool

        desc, result = await dispatch_ai_tool(tool, content, session_id, owner=owner)
    elif tool == "manage_skills":
        desc = "manage_skills"
        result = await do_manage_skills(content, owner=owner)
    elif tool == "browse_skills":
        from src.tool_implementations import do_browse_skills

        desc = "browse_skills"
        result = await do_browse_skills(
            content,
            owner=owner,
            workspace=workspace,
            disabled_tools=disabled_tools,
            session_id=session_id,
        )
    elif tool == "create_skill":
        from src.tool_implementations import do_create_skill

        desc = "create_skill"
        result = await do_create_skill(content, owner=owner, session_id=session_id)
    elif tool == "read_skill":
        from src.tool_implementations import do_read_skill

        desc = f"read_skill: {content.split(chr(10))[0].strip()[:60]}"
        result = await do_read_skill(
            content, owner=owner, workspace=workspace, session_id=session_id
        )
    elif tool == "web_search":
        from src.tool_implementations import do_web_search

        desc = f"web_search: {content.split(chr(10))[0].strip()[:80]}"
        result = await do_web_search(content, owner=owner, session_id=session_id)
    elif tool == "web_fetch":
        from src.tool_implementations import do_web_fetch

        desc = f"web_fetch: {content.split(chr(10))[0].strip()[:80]}"
        result = await do_web_fetch(content, owner=owner, session_id=session_id)
    elif tool == "get_news":
        from src.tool_implementations import do_get_news

        desc = f"get_news: {content.split(chr(10))[0].strip()[:80]}"
        result = await do_get_news(content, owner=owner, session_id=session_id)
    elif tool == "get_weather":
        from src.tool_implementations import do_get_weather

        desc = f"get_weather: {content.split(chr(10))[0].strip()[:60]}"
        result = await do_get_weather(content, owner=owner)
    elif tool == "render_widget":
        from src.declarative_widgets import display_title as widget_title
        from src.declarative_widgets import do_render_widget

        desc = f"render_widget: {widget_title(content)}"
        result = await do_render_widget(content)
    elif tool == "render_ui":
        from src.interactive_ui import display_title, do_render_ui

        desc = f"render_ui: {display_title(content)[:80]}"
        result = await do_render_ui(content, owner=owner, session_id=session_id)
    elif tool == "background_task":
        from src.tool_implementations import do_background_task

        desc = f"background_task: {content.split(chr(10))[0].strip()[:80]}"
        result = await do_background_task(content, session_id=session_id)
    elif tool == "api_call":
        first_line = content.split("\n")[0].strip()[:60]
        desc = f"api_call: {first_line}"
        result = await do_api_call(content)
    elif tool == "manage_endpoints":
        desc = "manage_endpoints"
        result = await do_manage_endpoints(content, owner=owner)
    elif tool == "manage_mcp":
        desc = "manage_mcp"
        result = await do_manage_mcp(content, owner=owner)
    elif tool == "manage_tokens":
        desc = "manage_tokens"
        result = await do_manage_tokens(content, owner=owner)
    elif tool == "manage_documents":
        desc = "manage_documents"
        result = await do_manage_documents(content, owner=owner)
    elif tool == "manage_settings":
        desc = "manage_settings"
        result = await do_manage_settings(content, owner=owner)
    elif tool == "query_sql":
        desc = "query_sql"
        result = await do_query_sql(content, owner=owner, session_id=session_id)
    elif tool == "db_memory":
        from src.db_memory import do_db_memory

        desc = "db_memory"
        result = await do_db_memory(content, owner=owner)
    elif tool == "memory":
        from src.projects import memory_key
        from src.user_memory import do_memory

        desc = "memory"
        result = await do_memory(content, owner=memory_key(owner, session_id))
    elif tool == "search_knowledge":
        result = await do_search_knowledge(content, owner=owner, session_id=session_id)
        _hits = len(result.get("rag_sources") or [])
        desc = f"search_knowledge: {_hits} hit(s)"
    elif tool == "list_knowledge":
        from src.tool_implementations import do_list_knowledge

        desc = "list_knowledge"
        result = await do_list_knowledge(content, owner=owner)
    elif tool == "read_knowledge":
        from src.tool_implementations import do_read_knowledge

        result = await do_read_knowledge(content, session_id=session_id, owner=owner)
        desc = f"read_knowledge: {result.get('label') or 'error'}"
    elif tool == "grep_knowledge":
        from src.tool_implementations import do_grep_knowledge

        desc = "grep_knowledge"
        result = await do_grep_knowledge(content, owner=owner)
    elif tool == "delegate":
        from src.subagents import run_tasks

        result = await run_tasks(content, session_id=session_id, progress_cb=progress_cb)
        desc = f"delegate: {result.get('label') or 'error'}"
    elif tool == "continue_task":
        from src.subagents import continue_task

        result = await continue_task(content, session_id=session_id, progress_cb=progress_cb)
        desc = f"continue_task: {result.get('label') or 'error'}"
    elif tool == "expand_output":
        desc = "expand_output"
        from src.context_optimizer import do_expand_output

        result = do_expand_output(content)
    elif tool == "find_tools":
        from src.tool_catalog import do_find_tools

        desc = "find_tools"
        result = do_find_tools(content)
    elif tool == "run_tool":
        # Only reached when a run_tool call couldn't be unwrapped into the
        # catalog tool it names (see agent_loop._resolve_tool_blocks).
        desc = "run_tool: invalid call"
        result = {"error": content, "exit_code": 1}
    elif tool == "edit_file":
        result = await _try_sandbox_file_tool(
            tool=tool, content=content, session_id=session_id, owner=owner
        )
        if result is None:
            result = await _do_edit_file(content, workspace=workspace)
        desc = result.get("output") or result.get("error") or "edit_file"
    elif tool == "show_image":
        result = await _do_show_image(content, session_id=session_id, owner=owner)
        desc = result.get("output") or result.get("error") or "show_image"
    elif tool == "view_image":
        result = await _do_view_image(content, session_id=session_id, owner=owner)
        desc = "view_image"
    elif tool == "run_cell":
        result = await _do_run_cell(content, session_id=session_id, owner=owner)
        desc = "run_cell"
    elif tool == "vault_search":
        desc = "vault_search"
        result = await do_vault_search(content, owner=owner)
    elif tool == "vault_get":
        desc = "vault_get"
        result = await do_vault_get(content, owner=owner)
    elif tool == "vault_unlock":
        desc = "vault_unlock"
        result = await do_vault_unlock(content, owner=owner)
    elif tool.startswith("mcp__"):
        # MCP tool dispatch
        mcp = get_mcp_manager()
        if mcp:
            try:
                args = json.loads(content) if content.strip().startswith("{") else {}
            except (json.JSONDecodeError, TypeError):
                args = {}
            desc = f"mcp: {tool}"
            result = await mcp.call_tool(tool, args)
        else:
            desc = f"mcp: {tool}"
            result = {"error": "MCP manager not available", "exit_code": 1}
    else:
        desc = f"unknown: {tool}"
        result = {"error": f"Unknown tool type: {tool}", "exit_code": 1}

    logger.info(f"Tool executed: {desc} -> exit_code={result.get('exit_code', 'n/a')}")
    return desc, result


# ---------------------------------------------------------------------------
# Result formatting
# ---------------------------------------------------------------------------

# Keys handled by the dedicated branches below — never echo them as raw JSON.
_FORMATTER_HANDLED_KEYS = {
    "stdout",
    "stderr",
    "exit_code",
    "content",
    "size",
    "response",
    "results",
    "session_id",
    "name",
    "model",
    "session_name",
    "success",
    "path",
    "action",
    "title",
    "doc_id",
    "version",
    "applied",
    "error",
    "output",
    # MCP images (base64) go to the chat, not into the model's context: echoed
    # here they arrived cut off at 8000 characters and the model tried to decode them.
    "images",
    # query_sql already renders its rows as a markdown table in `output`.
    # Without these, the generic `**data:**` echo below re-serialized the SAME
    # rows as indented JSON — every SQL call cost ~2x its rows in context, and
    # a data-heavy turn burned the window on duplicated tables.
    "rows",
    "row_count",
    "truncated",
    "spill_path",
    # A widget is the USER's copy of the answer (see src/widgets.py); `output`
    # already carries the model's. Echoing the payload here would put the same
    # forecast in context twice — once as prose, once as raw JSON — and the JSON
    # copy is the one the model would start reading numbers out of.
    "widget",
}


def format_tool_result(description: str, result: Dict) -> str:
    """Format a tool result into text for feeding back to the LLM."""
    parts = [f"### {description}"]

    if "stdout" in result:
        if result["stdout"]:
            parts.append(f"**stdout:**\n```\n{result['stdout']}\n```")
        if result["stderr"]:
            parts.append(f"**stderr:**\n```\n{result['stderr']}\n```")
        parts.append(f"**exit_code:** {result.get('exit_code', 'unknown')}")
    elif "output" in result:
        # bash / python canonical result shape: {"output": ..., "exit_code": ...}
        parts.append(f"```\n{result['output']}\n```")
        if result.get("exit_code") not in (0, None):
            parts.append(f"**exit_code:** {result['exit_code']}")
    elif "content" in result:
        parts.append(
            f"**content ({result.get('size', '?')} chars):**\n```\n{result['content']}\n```"
        )
    elif "response" in result:
        model = result.get("model", result.get("session_name", ""))
        if model:
            parts.append(f"**{model} responded:**\n{result['response']}")
        else:
            parts.append(result["response"])
    elif "results" in result:
        parts.append(result["results"])
    elif "session_id" in result and "name" in result:
        parts.append(
            f"Session created: **{result['name']}** (id: `{result['session_id']}`, model: {result.get('model', 'unknown')})"
        )
    elif "success" in result:
        if result["success"]:
            parts.append(f"File written: {result['path']} ({result['size']} bytes)")
        else:
            parts.append(f"Error: {result.get('error', 'unknown')}")
    elif "action" in result:
        action = result["action"]
        if action == "create":
            parts.append(
                f'Document created: "{result.get("title", "")}" (id: {result["doc_id"]}, v{result["version"]})'
            )
        elif action == "update":
            parts.append(f'Document updated: "{result.get("title", "")}" (v{result["version"]})')
        elif action == "edit":
            parts.append(
                f'Document edited: "{result.get("title", "")}" (v{result.get("version", "?")}, {result.get("applied", 0)} edit(s) applied)'
            )
    elif "error" in result:
        parts.append(f"**Error:** {result['error']}")

    # Surface any additional structured payload (events, tasks, notes, calendars,
    # documents, attachments, etc.) that the dedicated branches above don't show.
    # Without this, tools that return {"response": "...", "events": [...]} would
    # silently drop the events list and the model would only see the summary line.
    extra = {k: v for k, v in result.items() if k not in _FORMATTER_HANDLED_KEYS}
    if extra:
        try:
            extra_json = json.dumps(extra, indent=2, default=str, ensure_ascii=False)
            # Cap to avoid blowing the context window on huge payloads.
            if len(extra_json) > 8000:
                extra_json = extra_json[:8000] + f"\n... (truncated, {len(extra_json)} chars total)"
            parts.append(f"**data:**\n```json\n{extra_json}\n```")
        except (TypeError, ValueError):
            pass

    return "\n".join(parts)
