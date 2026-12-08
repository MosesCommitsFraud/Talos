"""Model test runner (src/modeltest/runner.py): asking the questions, recording
what came back and what changed, stopping, continuing after a restart."""

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src import agent_runs
from src.modeltest import config as mt_config
from src.modeltest import runner
from src.modeltest.db import ModelTestQuestion, ModelTestResult, ModelTestRun, create_tables

SNAP = {"max_rounds": 0, "prompt_style": "lean", "tools_off": [], "skills": {"pdf": True}}


@pytest.fixture
def env(monkeypatch, tmp_path):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    create_tables(engine)
    local = sessionmaker(bind=engine)
    monkeypatch.setattr(runner, "SessionLocal", local)
    monkeypatch.setattr(mt_config, "CONFIG_PATH", str(tmp_path / "config.json"))
    monkeypatch.setattr(runner, "POLL_S", 0.01)
    monkeypatch.setattr(runner, "ensure_test_user", lambda: runner.TEST_USER)
    monkeypatch.setattr(runner, "clear_memory", lambda: [])
    monkeypatch.setattr(runner, "memory_titles", lambda: [])
    monkeypatch.setattr(runner, "remove_traces", lambda before: [])
    snap = {"value": dict(SNAP)}
    monkeypatch.setattr(runner, "setup_snapshot", lambda: dict(snap["value"]))
    monkeypatch.setattr(runner, "hooks", {"answered": None, "finished": None})
    monkeypatch.setattr(runner, "_stop_requested", set())

    asked = []
    chats = {}

    async def create_chat(name, endpoint_id, model, owner):
        sid = f"s{len(chats) + 1}"
        chats[sid] = {"name": name, "messages": []}
        return sid

    async def upload(name, content, owner):
        return "up1"

    async def start_turn(fields, owner):
        asked.append(fields)
        chat = chats[fields["session"]]
        chat["messages"] += [
            {"role": "user", "content": fields["message"], "metadata": {}, "timestamp": ""},
            {
                "role": "assistant",
                "content": "Antwort auf " + fields["message"],
                "metadata": {
                    "tool_events": [
                        {"tool": "python", "command": "1+1", "output": "2", "exit_code": 0}
                    ],
                    "stop_reason": "rounds_exhausted" if "Folge" in fields["message"] else None,
                },
                "timestamp": "",
            },
        ]
        return 200

    monkeypatch.setattr(runner, "create_chat", create_chat)
    monkeypatch.setattr(runner, "upload", upload)
    monkeypatch.setattr(runner, "start_turn", start_turn)
    monkeypatch.setattr(runner, "chat_messages", lambda sid: chats[sid]["messages"])
    monkeypatch.setattr(agent_runs, "is_active", lambda sid: False)

    with local() as db:
        db.add_all(
            [
                ModelTestQuestion(
                    id="ALG-01",
                    category="ALG",
                    prompt="Frage eins",
                    follow_ups=["Folgefrage"],
                    flags={"web": True, "deep_research": True},
                    attachments=[],
                    extra={},
                ),
                ModelTestQuestion(
                    id="SQL-01",
                    category="SQL",
                    prompt="Frage zwei",
                    follow_ups=[],
                    flags={"db": True},
                    attachments=[],
                    extra={},
                ),
            ]
        )
        db.commit()
    return {"local": local, "asked": asked, "chats": chats, "snap": snap}


def _run(env, **opts):
    return runner.create_run(
        label="K9",
        endpoint_id="ep1",
        model="m1",
        question_ids=["ALG-01", "SQL-01", "GIBTSNICHT"],
        options={"runs": 2, "pause_between_turns_s": 0, **opts},
    )


async def test_asks_every_question_per_run_and_records_results(env):
    answered, finished = [], []

    async def on_answered(rid):
        answered.append(rid)

    async def on_finished(run_id):
        finished.append(run_id)

    runner.hooks.update(answered=on_answered, finished=on_finished)
    run_id = _run(env)
    await runner._execute(run_id)

    # Run 1 asks every question, then run 2: ALG-01 (2 turns), SQL-01, ALG-01, SQL-01
    assert [f["message"] for f in env["asked"]] == [
        "Frage eins",
        "Folgefrage",
        "Frage zwei",
        "Frage eins",
        "Folgefrage",
        "Frage zwei",
    ]
    first = env["asked"][0]
    assert "use_web" not in first  # web on: the switch is only sent to turn it off
    assert first["deep_research"] == "true" and first["use_db"] == "false"
    assert env["asked"][2]["use_db"] == "true" and env["asked"][2]["use_web"] == "false"
    assert env["chats"]["s1"]["name"] == "Modelltest K9 ALG-01 L1"

    with env["local"]() as db:
        run = db.get(ModelTestRun, run_id)
        assert run.status == "done" and run.question_ids == ["ALG-01", "SQL-01"]
        results = db.query(ModelTestResult).filter_by(run_id=run_id).all()
        assert {r.status for r in results} == {"answered"}
        alg = next(r for r in results if r.question_id == "ALG-01" and r.run_no == 1)
        assert [t["answer"] for t in alg.turns] == [
            "Antwort auf Frage eins",
            "Antwort auf Folgefrage",
        ]
        assert alg.tool_events[0]["tool"] == "python"
        assert "T2: rounds_exhausted" in alg.notes
        assert alg.metrics["Turn"] == "Gesamt"
    assert len(answered) == 4 and finished == [run_id]


async def test_setup_change_during_the_test_is_noted(env):
    run_id = _run(env, runs=1)
    with env["local"]() as db:
        db.get(ModelTestRun, run_id).setup_snapshot = dict(SNAP)
        db.commit()
    env["snap"]["value"] = {**SNAP, "skills": {"pdf": False}, "max_rounds": 20}
    await runner._execute(run_id)
    with env["local"]() as db:
        notes = db.query(ModelTestResult).filter_by(run_id=run_id, question_id="ALG-01").one().notes
    assert "seit Teststart: Skill ausgeschaltet: pdf" in notes
    assert "seit Teststart: Schrittlimit 0 -> 20" in notes


async def test_stop_leaves_the_rest_pending(env, monkeypatch):
    run_id = _run(env)
    real = runner.start_turn

    async def stop_after_first(fields, owner):
        status = await real(fields, owner)
        runner._stop_requested.add(run_id)
        return status

    monkeypatch.setattr(runner, "start_turn", stop_after_first)
    await runner._execute(run_id)
    with env["local"]() as db:
        assert db.get(ModelTestRun, run_id).status == "stopped"
        states = sorted(r.status for r in db.query(ModelTestResult).filter_by(run_id=run_id))
    assert states == ["pending", "pending", "pending", "skipped"]


async def test_interrupted_answer_is_asked_again(env):
    run_id = _run(env, runs=1)
    with env["local"]() as db:
        r = db.query(ModelTestResult).filter_by(run_id=run_id, question_id="ALG-01").one()
        r.status = "running"
        db.get(ModelTestRun, run_id).status = "running"
        db.commit()
    await runner._execute(run_id)
    with env["local"]() as db:
        r = db.query(ModelTestResult).filter_by(run_id=run_id, question_id="ALG-01").one()
    assert r.status == "answered" and "Neu gestellt nach Unterbrechung" in r.notes


async def test_turn_timeout_stops_the_turn(monkeypatch):
    stopped = []

    async def stop_and_wait(sid):
        stopped.append(sid)
        return True

    monkeypatch.setattr(agent_runs, "is_active", lambda sid: True)
    monkeypatch.setattr(agent_runs, "stop_and_wait", stop_and_wait)
    monkeypatch.setattr(runner, "POLL_S", 0.01)
    assert await runner._wait_idle("s1", 0.05, lambda: False) == "timeout"
    assert await runner._wait_idle("s2", 10, lambda: True) == "stopped"
    assert stopped == ["s1", "s2"]


async def test_failing_question_does_not_end_the_test(env, monkeypatch):
    async def broken(name, endpoint_id, model, owner):
        raise RuntimeError("Endpoint offline")

    monkeypatch.setattr(runner, "create_chat", broken)
    run_id = _run(env, runs=1)
    await runner._execute(run_id)
    with env["local"]() as db:
        results = db.query(ModelTestResult).filter_by(run_id=run_id).all()
        assert db.get(ModelTestRun, run_id).status == "done"
    assert {r.status for r in results} == {"failed"}
    assert "Endpoint offline" in results[0].notes[0]


def test_setup_changes_lists_differences():
    a = {**SNAP, "tools_off": ["x"]}
    b = {**SNAP, "tools_off": ["y"], "skills": {"pdf": True, "neu": True}, "prompt_style": "full"}
    assert runner.setup_changes(a, b) == [
        "Prompt-Stil lean -> full",
        "Tool ausgeschaltet: y",
        "Tool eingeschaltet: x",
        "Skill neu: neu",
    ]


def test_clip_keeps_head_and_tail():
    text = "a" * 2000 + "b" * 2000
    out = runner.clip(text, 100)
    assert out.startswith("a" * 50) and out.endswith("b" * 50) and "gekürzt" in out


async def test_one_test_at_a_time(env):
    run_id = _run(env, runs=1)
    runner.start(run_id)
    with pytest.raises(RuntimeError):
        runner.start(run_id)
    await runner._task
    assert runner.active_run() is None


async def test_start_from_a_worker_thread_runs_on_the_server_loop(env, monkeypatch):
    """Sync routes run in a thread without an event loop; starting there used to
    fail with "no running event loop" and left a run that only looked live."""
    import asyncio

    monkeypatch.setattr(runner, "_loop", asyncio.get_running_loop())
    run_id = _run(env, runs=1)
    await asyncio.to_thread(runner.start, run_id)
    assert runner.active_run() == run_id
    await asyncio.wrap_future(runner._task)
    assert runner.active_run() is None
    with env["local"]() as db:
        assert db.get(ModelTestRun, run_id).status == "done"


def test_start_without_a_loop_refuses_and_keeps_nothing_live(env, monkeypatch):
    monkeypatch.setattr(runner, "_loop", None)
    monkeypatch.setattr(runner, "_task", None)
    run_id = _run(env, runs=1)
    with pytest.raises(RuntimeError):
        runner.start(run_id)
    runner.mark_failed_start(run_id, "kein Loop")
    assert runner.active_run() is None
    with env["local"]() as db:
        assert db.get(ModelTestRun, run_id).status == "failed"


async def test_stop_marks_a_run_nobody_is_working_on(env, monkeypatch):
    monkeypatch.setattr(runner, "_task", None)
    run_id = _run(env, runs=1)  # status "queued", no task
    assert await runner.stop(run_id) is True
    with env["local"]() as db:
        assert db.get(ModelTestRun, run_id).status == "stopped"
    assert await runner.stop(run_id) is False  # already stopped


async def test_restart_resumes_one_run_and_marks_the_others(env, monkeypatch):
    monkeypatch.setattr(runner, "_task", None)
    monkeypatch.setattr(runner, "RESUME_DELAY_S", 0)
    first, second = _run(env, runs=1), _run(env, runs=1)
    with env["local"]() as db:
        db.get(ModelTestRun, first).status = "running"
        db.get(ModelTestRun, first).started_at = runner.utcnow_naive()
        db.commit()
    await runner.resume_unfinished()
    assert runner.active_run() == first
    await runner._task
    with env["local"]() as db:
        assert db.get(ModelTestRun, first).status == "done"
        assert db.get(ModelTestRun, second).status == "interrupted"
