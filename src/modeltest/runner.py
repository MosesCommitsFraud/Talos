"""Running a model test on the server, with nobody watching.

One test run asks every selected question `runs` times: run 1 goes through the
whole list, then run 2, and so on, the way the hand-run tests did. Each
question gets a fresh chat of the technical user `modelltest`; its follow-ups
go into the same chat.

Every request goes through Talos's own routes, called in-process the way
src/goal_driver.py does it (ASGI call with the internal token and an owner),
so context building, knowledge search, attachments, saving and metrics are
exactly those of a normal chat. A second way to run a turn would drift.

What a result depends on besides the model is recorded: the step limit, the
prompt style, switched-off tools and library skills, and memory entries the
model wrote. The technical user's memory is emptied before each question so no
answer is shaped by an earlier one.

State lives in the database. A restart of Talos finds running tests and goes
on with them: finished answers are kept, the interrupted question is asked
again in a new chat.

Grading is not done here. After each answer `hooks["answered"]` is called with
the result id, and at the end `hooks["finished"]` with the run id; the grader
(grader.py) registers both.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time
import uuid
from datetime import datetime, timedelta
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlencode

from src.modeltest import catalog
from src.modeltest import config as mt_config
from src.modeltest.db import (
    ModelTestQuestion,
    ModelTestResult,
    ModelTestRun,
    SessionLocal,
    utcnow_naive,
)

logger = logging.getLogger(__name__)

TEST_USER = "modelltest"
TEST_USER_DISPLAY = "Modelltest (System)"
CHAT_PATH = "/api/chat_stream"
POLL_S = 2.0
LIVE_STATUSES = ("queued", "running", "grading")
RESUME_DELAY_S = 10
TOOL_OUTPUT_CLIP = 1500

_app: Any = None
_auth_manager: Any = None
_loop: Optional[asyncio.AbstractEventLoop] = None  # the server's loop, the runs live on it
_task: Any = None  # asyncio.Task, or a concurrent Future when started from a worker thread
_active_run: Optional[str] = None
_stop_requested: set = set()
_current_session: Dict[str, str] = {}  # run id -> chat being asked
_background: set = set()

# Registered by grader.py; plain callables so the runner stays testable alone.
hooks: Dict[str, Optional[Callable[..., Awaitable[None]]]] = {"answered": None, "finished": None}


def attach(app: Any, auth_manager: Any = None) -> None:
    """Called at startup: the app to send requests into, and the user store."""
    global _app, _auth_manager, _loop
    _app = app
    _auth_manager = auth_manager or getattr(getattr(app, "state", None), "auth_manager", None)
    try:
        _loop = asyncio.get_running_loop()
    except RuntimeError:
        pass


def active_run() -> Optional[str]:
    return _active_run if _task and not _task.done() else None


# ── The technical user ──────────────────────────────────────────────────────


def ensure_test_user() -> str:
    """The account the test chats belong to. An admin, like the people who ran
    the tests by hand (skill creation and some tools need it), with a random
    password nobody knows."""
    auth = _auth_manager
    if auth is None:
        raise RuntimeError("Talos-Benutzerverwaltung nicht verfügbar")
    if TEST_USER not in getattr(auth, "users", {}):
        auth.create_user(TEST_USER, secrets.token_urlsafe(48), is_admin=True)
        try:
            auth.set_display_name(TEST_USER, TEST_USER_DISPLAY)
        except Exception:
            pass
    return TEST_USER


def clear_memory() -> List[str]:
    """Empty the test user's memory; returns the titles it held."""
    from src import user_memory

    entries = memory_titles()
    user_memory.remove_all(TEST_USER)
    return entries


def remove_traces(skills_before: Dict[str, Any]) -> List[str]:
    """Undo what a question left behind for the next one: library skills the
    test user created and database notes it wrote. In K5 the skill made in
    SKL-15 was there for every later question, and DB notes from SQL-01 helped
    later SQL questions. Returns a note per removal."""
    notes: List[str] = []
    try:
        from core.database import SessionLocal as CoreSession
        from core.database import SharedSkill
        from services.memory import shared_skills

        with CoreSession() as db:
            made = [
                k.name
                for k in db.query(SharedSkill).filter(SharedSkill.uploaded_by == TEST_USER)
                if k.name not in (skills_before or {})
            ]
        for name in made:
            if shared_skills.delete_skill(name, TEST_USER, is_admin=True):
                notes.append(f"Skill {name} nach der Frage entfernt")
    except Exception as e:
        logger.warning("modelltest: could not remove test skills: %s", e)
    try:
        from src import db_memory

        removed = db_memory.remove_by_author(TEST_USER)
        if removed:
            notes.append("DB-Notizen nach der Frage entfernt: " + "; ".join(removed))
    except Exception as e:
        logger.warning("modelltest: could not remove test db notes: %s", e)
    return notes


def memory_titles() -> List[str]:
    from src import user_memory

    try:
        return [f"#{e['id']} {e['title']}" for e in user_memory.listing(TEST_USER)["entries"]]
    except Exception:
        return []


# ── Setup the answers depend on ─────────────────────────────────────────────


def setup_snapshot() -> Dict[str, Any]:
    from core.database import SessionLocal as CoreSession
    from core.database import SharedSkill
    from src.settings import load_settings

    s = load_settings()
    with CoreSession() as db:
        skills = {k.name: bool(k.enabled) for k in db.query(SharedSkill).all()}
    return {
        "max_rounds": int(s.get("agent_max_rounds") or 0),
        "prompt_style": s.get("agent_prompt_style") or "",
        "tools_off": sorted(s.get("disabled_tools") or []),
        "skills": skills,
        "talos_version": _talos_version(),
    }


def _talos_version() -> str:
    import os

    for key in ("TALOS_VERSION", "GIT_COMMIT", "SOURCE_COMMIT"):
        if os.getenv(key):
            return os.getenv(key, "")
    return ""


def setup_changes(before: Optional[Dict[str, Any]], after: Optional[Dict[str, Any]]) -> List[str]:
    """What differs between two snapshots, as notes for a result."""
    if not before or not after:
        return []
    out = []
    if before.get("max_rounds") != after.get("max_rounds"):
        out.append(f"Schrittlimit {before.get('max_rounds')} -> {after.get('max_rounds')}")
    if before.get("prompt_style") != after.get("prompt_style"):
        out.append(f"Prompt-Stil {before.get('prompt_style')} -> {after.get('prompt_style')}")
    a, b = set(before.get("tools_off") or []), set(after.get("tools_off") or [])
    if b - a:
        out.append("Tool ausgeschaltet: " + ", ".join(sorted(b - a)))
    if a - b:
        out.append("Tool eingeschaltet: " + ", ".join(sorted(a - b)))
    sa, sb = before.get("skills") or {}, after.get("skills") or {}
    for name in sorted(set(sa) | set(sb)):
        was, now = sa.get(name), sb.get(name)
        if was == now:
            continue
        if was is None:
            out.append("Skill neu: " + name)
        elif now is None:
            out.append("Skill entfernt: " + name)
        else:
            out.append(("Skill eingeschaltet: " if now else "Skill ausgeschaltet: ") + name)
    return out


# ── Requests into the app ───────────────────────────────────────────────────


def _headers(owner: str, body: bytes, content_type: str) -> List[Tuple[bytes, bytes]]:
    from core.middleware import INTERNAL_TOOL_HEADER, INTERNAL_TOOL_TOKEN

    now = datetime.now().astimezone()
    offset = int((now.utcoffset() or timedelta()).total_seconds() // 60)
    headers = {
        "host": "127.0.0.1",
        "content-type": content_type,
        "content-length": str(len(body)),
        "user-agent": "talos-modelltest",
        INTERNAL_TOOL_HEADER.lower(): INTERNAL_TOOL_TOKEN,
        "x-talos-owner": owner,
        "x-tz-offset": str(offset),
        "x-tz-name": str(now.tzinfo) if now.tzinfo else "",
    }
    return [(k.encode("latin-1"), v.encode("latin-1", "replace")) for k, v in headers.items()]


def _scope(method: str, path: str, headers) -> Dict[str, Any]:
    return {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        # From this machine, with no forwarding headers: the only kind of
        # request the internal token is accepted from.
        "client": ("127.0.0.1", 0),
        "server": ("127.0.0.1", 80),
        "state": {},
    }


async def request(
    method: str, path: str, body: bytes, content_type: str, owner: str
) -> Tuple[int, bytes]:
    """A complete request into the app; returns status and body."""
    status = 0
    chunks: List[bytes] = []
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.sleep(3600)
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status
        if message["type"] == "http.response.start":
            status = int(message.get("status") or 0)
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body") or b"")

    await _app(_scope(method, path, _headers(owner, body, content_type)), receive, send)
    return status, b"".join(chunks)


async def start_turn(fields: Dict[str, str], owner: str) -> int:
    """Start one chat turn; returns the HTTP status once known. The turn runs
    on in Talos's run registry; its event stream is drained and dropped."""
    body = urlencode(fields).encode("utf-8")
    scope = _scope("POST", CHAT_PATH, _headers(owner, body, "application/x-www-form-urlencoded"))
    started: asyncio.Future = asyncio.get_running_loop().create_future()
    sent = False
    never = asyncio.Event()

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await never.wait()  # not a disconnect: the stream runs to its end
        return {"type": "http.disconnect"}

    async def send(message):
        if message.get("type") == "http.response.start" and not started.done():
            started.set_result(int(message.get("status") or 0))

    async def call():
        try:
            await _app(scope, receive, send)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not started.done():
                started.set_exception(exc)
            else:
                logger.warning("modelltest: turn stream ended badly: %s", exc)
        finally:
            if not started.done():
                started.set_result(0)

    task = asyncio.create_task(call())
    _background.add(task)
    task.add_done_callback(_background.discard)
    return await asyncio.wait_for(asyncio.shield(started), 120)


async def create_chat(name: str, endpoint_id: str, model: str, owner: str) -> str:
    body = urlencode(
        {"name": name, "endpoint_id": endpoint_id, "model": model, "skip_validation": "true"}
    ).encode("utf-8")
    status, out = await request(
        "POST", "/api/session", body, "application/x-www-form-urlencoded", owner
    )
    if status != 200:
        raise RuntimeError(f"Chat anlegen fehlgeschlagen ({status}): {out[:300]!r}")
    data = json.loads(out)
    return data.get("id") or data.get("session_id")


async def upload(name: str, content: bytes, owner: str) -> str:
    boundary = "----talosmodelltest" + uuid.uuid4().hex
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="files"; filename="{name}"\r\n'
        "Content-Type: application/octet-stream\r\n\r\n"
    ).encode("utf-8")
    body += content + f"\r\n--{boundary}--\r\n".encode("ascii")
    status, out = await request(
        "POST", "/api/upload", body, f"multipart/form-data; boundary={boundary}", owner
    )
    if status != 200:
        raise RuntimeError(f"Anhang {name} hochladen fehlgeschlagen ({status})")
    files = json.loads(out).get("files") or []
    if not files or not files[0].get("id"):
        raise RuntimeError(f"Anhang {name}: keine Upload-ID")
    return files[0]["id"]


# ── Reading a finished chat ─────────────────────────────────────────────────


def chat_messages(session_id: str) -> List[Dict[str, Any]]:
    """The chat's messages, oldest first, metadata parsed (turn_metrics_export's input)."""
    from core.database import ChatMessage as DbMessage
    from core.database import SessionLocal as CoreSession

    with CoreSession() as db:
        rows = (
            db.query(DbMessage)
            .filter(DbMessage.session_id == session_id)
            .order_by(DbMessage.timestamp, DbMessage.id)
            .all()
        )
        out = []
        for m in rows:
            try:
                md = json.loads(m.meta_data) if m.meta_data else {}
            except Exception:
                md = {}
            out.append(
                {
                    "role": m.role,
                    "content": m.content or "",
                    "metadata": md,
                    "timestamp": m.timestamp.isoformat(timespec="seconds") if m.timestamp else "",
                }
            )
        return out


def clip(text: str, limit: int = TOOL_OUTPUT_CLIP) -> str:
    text = text or ""
    if len(text) <= limit:
        return text
    half = limit // 2
    return text[:half] + f"\n… [{len(text) - limit} Zeichen gekürzt] …\n" + text[-half:]


def summarize_chat(messages: List[Dict[str, Any]], session_id: str) -> Dict[str, Any]:
    """Turns, tool calls and the metrics total of one chat."""
    from src import turn_metrics_export

    turns: List[Dict[str, Any]] = []
    tools: List[Dict[str, Any]] = []
    for m in messages:
        md = m.get("metadata") or {}
        if md.get("hidden"):
            continue
        if m["role"] == "user":
            turns.append({"user": m["content"], "answer": "", "stop_reason": None})
        elif m["role"] == "assistant":
            if not turns:
                turns.append({"user": "", "answer": "", "stop_reason": None})
            turn = turns[-1]
            turn["answer"] = (turn["answer"] + "\n\n" + m["content"]).strip()
            turn["stop_reason"] = md.get("stop_reason") or turn["stop_reason"]
            for ev in md.get("tool_events") or []:
                command = ev.get("command") or ev.get("args") or ""
                if not isinstance(command, str):
                    command = json.dumps(command, ensure_ascii=False)
                tools.append(
                    {
                        "turn": len(turns),
                        "round": ev.get("round"),
                        "tool": ev.get("tool"),
                        "command": clip(command, 600),
                        "output": clip(str(ev.get("output") or "")),
                        "exit_code": ev.get("exit_code"),
                        "has_image": bool(ev.get("screenshot") or ev.get("created_images")),
                        "widget": (ev.get("widget") or {}).get("type")
                        if ev.get("widget")
                        else None,
                    }
                )
    rows = turn_metrics_export.build_rows(messages, session_id) if messages else []
    total = rows[-1] if rows else {}
    metrics = {k: v for k, v in total.items() if k != "detail"}
    if total.get("detail"):
        metrics["detail"] = total["detail"]
    return {"turns": turns, "tool_events": tools, "metrics": metrics}


# ── One question ─────────────────────────────────────────────────────────────


async def _wait_idle(session_id: str, timeout_s: float, stop_check: Callable[[], bool]) -> str:
    """Wait until the chat's run ended. Returns "done", "timeout" or "stopped"."""
    from src import agent_runs

    deadline = time.monotonic() + timeout_s
    while agent_runs.is_active(session_id):
        if stop_check():
            await agent_runs.stop_and_wait(session_id)
            return "stopped"
        if time.monotonic() > deadline:
            await agent_runs.stop_and_wait(session_id)
            return "timeout"
        await asyncio.sleep(POLL_S)
    return "done"


def _turn_fields(
    q: ModelTestQuestion, session_id: str, message: str, opts: Dict[str, Any]
) -> Dict[str, str]:
    flags = q.flags or {}
    fields = {
        "message": message,
        "session": session_id,
        "use_rag": "true" if flags.get("rag") else "false",
        "use_db": "true" if flags.get("db") else "false",
        "reasoning_effort": str(opts.get("reasoning_effort") or "low"),
        "lang": "de",
    }
    if not flags.get("web"):
        fields["use_web"] = "false"
    if flags.get("deep_research"):
        fields["deep_research"] = "true"
    return fields


async def ask_question(
    run: Dict[str, Any], q: ModelTestQuestion, run_no: int, result_id: int
) -> None:
    """Ask one question with its follow-ups and store what came back."""
    opts = run["options"]
    rid = run["id"]
    owner = TEST_USER
    with SessionLocal() as db:
        prior = db.get(ModelTestResult, result_id)
        notes: List[str] = list(prior.notes or []) if prior else []
    cleared = clear_memory()
    if cleared:
        notes.append("Memory vor der Frage geleert: " + ", ".join(cleared))
    before = setup_snapshot()
    started = utcnow_naive()
    name = f"Modelltest {run['label']} {q.id} L{run_no}"
    session_id = await create_chat(name, run["endpoint_id"], run["model"], owner)
    _current_session[rid] = session_id
    _update_result(result_id, session_id=session_id, status="running", started_at=started)

    attach_ids = []
    for entry in q.attachments or []:
        path = catalog.attachment_path(entry)
        if not path:
            notes.append(f"Anhang {entry.get('name')} fehlt im Katalog")
            continue
        with open(path, "rb") as f:
            attach_ids.append(await upload(entry.get("name") or "datei", f.read(), owner))

    question_deadline = time.monotonic() + float(opts["question_timeout_min"]) * 60
    messages = [q.prompt, *(q.follow_ups or [])]
    for i, text in enumerate(messages):
        if rid in _stop_requested:
            notes.append("Test gestoppt")
            break
        if time.monotonic() > question_deadline:
            notes.append(f"Zeitlimit je Frage erreicht, {len(messages) - i} Turn(s) nicht gestellt")
            break
        fields = _turn_fields(q, session_id, text, opts)
        if i == 0 and attach_ids:
            fields["attachments"] = json.dumps(attach_ids)
        status = await start_turn(fields, owner)
        if status != 200:
            notes.append(f"T{i + 1}: Chat-Anfrage abgelehnt ({status})")
            break
        await asyncio.sleep(0.5)
        timeout = min(
            float(opts["turn_timeout_min"]) * 60, max(1.0, question_deadline - time.monotonic())
        )
        how = await _wait_idle(session_id, timeout, lambda: rid in _stop_requested)
        if how == "timeout":
            notes.append(f"T{i + 1}: nach {round(timeout / 60)} min gestoppt (Zeitlimit)")
        elif how == "stopped":
            notes.append(f"T{i + 1}: abgebrochen (Test gestoppt)")
            break
        if i < len(messages) - 1:
            await asyncio.sleep(float(opts["pause_between_turns_s"]))

    after = setup_snapshot()
    notes += setup_changes(before, after)
    notes += ["seit Teststart: " + n for n in setup_changes(run["setup_snapshot"], before)]
    new_memory = memory_titles()
    if new_memory:
        notes.append("Memory neu: " + ", ".join(new_memory))
    notes += remove_traces(before.get("skills") or {})
    summary = summarize_chat(chat_messages(session_id), session_id)
    for n, turn in enumerate(summary["turns"], start=1):
        if turn.get("stop_reason"):
            notes.append(f"T{n}: {turn['stop_reason']}")
    finished = utcnow_naive()
    stopped = rid in _stop_requested and any(
        "Test gestoppt" in n or "abgebrochen" in n for n in notes
    )
    _update_result(
        result_id,
        status="skipped" if stopped else "answered",
        finished_at=finished,
        duration_s=(finished - started).total_seconds(),
        turns=summary["turns"],
        tool_events=summary["tool_events"],
        metrics=summary["metrics"],
        notes=notes,
    )
    _current_session.pop(rid, None)
    if not stopped and hooks.get("answered"):
        try:
            await hooks["answered"](result_id)
        except Exception as e:
            logger.warning("modelltest: grading hook failed for result %s: %s", result_id, e)


def _update_result(result_id: int, **fields) -> None:
    with SessionLocal() as db:
        r = db.get(ModelTestResult, result_id)
        if r is None:
            return
        for k, v in fields.items():
            setattr(r, k, v)
        db.commit()


def _update_run(run_id: str, **fields) -> None:
    with SessionLocal() as db:
        r = db.get(ModelTestRun, run_id)
        if r is None:
            return
        for k, v in fields.items():
            setattr(r, k, v)
        db.commit()


# ── A whole test run ─────────────────────────────────────────────────────────


def create_run(
    *,
    label: str,
    endpoint_id: str,
    model: str,
    question_ids: List[str],
    options: Dict[str, Any],
    note: str = "",
    started_by: str = "",
) -> str:
    opts = mt_config.clean(options, mt_config.load())
    run_id = "mt_" + secrets.token_hex(6)
    with SessionLocal() as db:
        known = {
            q.id for q in db.query(ModelTestQuestion).filter(ModelTestQuestion.id.in_(question_ids))
        }
        ids = [q for q in question_ids if q in known]
        if not ids:
            raise ValueError("Keine der gewählten Fragen ist im Katalog.")
        db.add(
            ModelTestRun(
                id=run_id,
                label=label.strip()[:80] or "Test",
                note=note.strip() or None,
                endpoint_id=endpoint_id,
                model=model,
                runs=int(opts["runs"]),
                question_ids=ids,
                options=opts,
                grader_model=opts.get("grader_model") if opts.get("grader_enabled") else None,
                status="queued",
                started_by=started_by or None,
            )
        )
        db.flush()  # the results refer to the run
        for run_no in range(1, int(opts["runs"]) + 1):
            for qid in ids:
                db.add(
                    ModelTestResult(run_id=run_id, question_id=qid, run_no=run_no, status="pending")
                )
        db.commit()
    return run_id


def _run_dict(run: ModelTestRun) -> Dict[str, Any]:
    return {
        "id": run.id,
        "label": run.label,
        "endpoint_id": run.endpoint_id,
        "model": run.model,
        "runs": run.runs,
        "question_ids": list(run.question_ids or []),
        "options": dict(run.options or {}),
        "setup_snapshot": dict(run.setup_snapshot or {}),
    }


def start(run_id: str) -> None:
    """Start (or continue) a test run in the background. One at a time.

    The run is a task on the server's event loop, so it goes on when the
    browser that started it is closed or loses the connection. Callable from
    the loop itself and from a worker thread (sync routes run in one)."""
    global _task, _active_run
    if active_run():
        raise RuntimeError(f"Es läuft schon ein Test ({active_run()}).")
    try:
        here = asyncio.get_running_loop()
    except RuntimeError:
        here = None
    if here is None and (_loop is None or not _loop.is_running()):
        raise RuntimeError("Talos ist noch nicht fertig gestartet. Bitte gleich nochmal versuchen.")
    _stop_requested.discard(run_id)
    _active_run = run_id  # before the task exists: its end clears it
    if here is not None:
        _task = here.create_task(_execute(run_id))
    else:
        _task = asyncio.run_coroutine_threadsafe(_execute(run_id), _loop)


def _mark_orphan(run_id: str, status: str, note: str) -> bool:
    """A run the database calls live but no task is working on (start failed,
    or Talos stopped while it waited). Returns True if one was marked."""
    with SessionLocal() as db:
        run = db.get(ModelTestRun, run_id)
        if run is None or run.status not in LIVE_STATUSES:
            return False
        run.status = status
        run.status_note = note
        run.current_question = None
        run.finished_at = utcnow_naive()
        for r in db.query(ModelTestResult).filter_by(run_id=run_id, status="running"):
            r.status = "pending"
        db.commit()
    return True


def mark_failed_start(run_id: str, reason: str) -> None:
    _mark_orphan(run_id, "failed", f"Start fehlgeschlagen: {reason}"[:500])


async def stop(run_id: str) -> bool:
    """Stop a running test after cancelling the turn being asked. A run that
    only the database thinks is live is marked stopped right away."""
    from src import agent_runs

    if active_run() != run_id:
        return _mark_orphan(run_id, "stopped", "Gestoppt (lief nicht im Hintergrund)")
    _stop_requested.add(run_id)
    sid = _current_session.get(run_id)
    if sid and agent_runs.is_active(sid):
        await agent_runs.stop_and_wait(sid)
    return True


async def _execute(run_id: str) -> None:
    try:
        await _execute_inner(run_id)
    except Exception as e:
        logger.exception("modelltest: test run %s failed", run_id)
        _update_run(run_id, status="failed", status_note=str(e)[:500], finished_at=utcnow_naive())
    finally:
        global _active_run
        _current_session.pop(run_id, None)
        if _active_run == run_id:
            _active_run = None


async def _execute_inner(run_id: str) -> None:
    ensure_test_user()
    with SessionLocal() as db:
        run_row = db.get(ModelTestRun, run_id)
        if run_row is None:
            return
        if not run_row.setup_snapshot:
            run_row.setup_snapshot = setup_snapshot()
        run_row.status = "running"
        run_row.status_note = None
        run_row.started_at = run_row.started_at or utcnow_naive()
        run_row.finished_at = None
        # An answer cut off by a restart is asked again in a new chat.
        for r in db.query(ModelTestResult).filter_by(run_id=run_id, status="running"):
            r.status = "pending"
            r.notes = list(r.notes or []) + ["Neu gestellt nach Unterbrechung"]
        db.commit()
        run = _run_dict(run_row)
        started_at = run_row.started_at
    opts = run["options"]
    limit_h = float(opts.get("run_max_hours") or 0)
    for run_no in range(1, run["runs"] + 1):
        for qid in run["question_ids"]:
            if run_id in _stop_requested:
                _update_run(
                    run_id, status="stopped", finished_at=utcnow_naive(), current_question=None
                )
                return
            if limit_h and utcnow_naive() - started_at > timedelta(hours=limit_h):
                _update_run(
                    run_id,
                    status="stopped",
                    status_note=f"Gesamtdauer von {limit_h:g} h erreicht",
                    finished_at=utcnow_naive(),
                    current_question=None,
                )
                return
            with SessionLocal() as db:
                result = (
                    db.query(ModelTestResult)
                    .filter_by(run_id=run_id, question_id=qid, run_no=run_no)
                    .first()
                )
                q = db.get(ModelTestQuestion, qid)
                if result is None or result.status != "pending":
                    continue
                if q is None:
                    result.status = "failed"
                    result.notes = ["Frage nicht mehr im Katalog"]
                    db.commit()
                    continue
                db.expunge(q)
                result_id = result.id
            _update_run(run_id, current_question=qid, current_run=run_no)
            try:
                await ask_question(run, q, run_no, result_id)
            except Exception as e:
                logger.warning("modelltest: %s L%s failed: %s", qid, run_no, e)
                _update_result(
                    result_id,
                    status="failed",
                    finished_at=utcnow_naive(),
                    notes=[f"Fehler: {e}"[:500]],
                )
            pause = float(opts.get("pause_between_questions_s") or 0)
            if pause:
                await asyncio.sleep(pause)
    _update_run(run_id, current_question=None, current_run=None)
    if hooks.get("finished"):
        _update_run(run_id, status="grading")
        await hooks["finished"](run_id)
    _update_run(run_id, status="done", finished_at=utcnow_naive())


async def resume_unfinished() -> None:
    """At startup: continue the test that was running when Talos stopped.
    Other runs still marked live (only one runs at a time) are marked
    interrupted, so they can be continued by hand."""
    global _loop
    _loop = asyncio.get_running_loop()
    await asyncio.sleep(RESUME_DELAY_S)  # let the app finish starting
    with SessionLocal() as db:
        live = (
            db.query(ModelTestRun)
            .filter(ModelTestRun.status.in_(LIVE_STATUSES))
            .order_by(ModelTestRun.started_at.is_(None), ModelTestRun.started_at)
            .all()
        )
        ids = [(r.id, r.status) for r in live]
    if active_run():
        return
    resumed = None
    for run_id, status in ids:
        if resumed is None and status in ("running", "grading"):
            resumed = run_id
            continue
        _mark_orphan(
            run_id, "interrupted", "Nicht gestartet bzw. unterbrochen. Fortsetzen möglich."
        )
    if resumed:
        logger.info("modelltest: continuing test run %s after restart", resumed)
        start(resumed)
