"""`[prompt-diff]` must point at the first piece that changed between prompts."""

import logging

import pytest

from src import prompt_diff


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    monkeypatch.setenv("TALOS_PROMPT_HEAD_FILE", str(tmp_path / "prompt_heads.json"))
    _restart()
    yield
    _restart()


def _restart():
    """What a new Talos process starts with: no prompts in memory."""
    prompt_diff._recent.clear()
    prompt_diff._saved_heads.clear()


SYS = {"role": "system", "content": "You are Talos."}
TOOLS = [{"type": "function", "function": {"name": "search"}}]


def _last(caplog):
    return [r.getMessage() for r in caplog.records if "[prompt-diff]" in r.getMessage()][-1]


def test_first_prompt(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], TOOLS)
    assert "first prompt since Talos start" in _last(caplog)


def test_follow_up_extends_previous(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    turn1 = [SYS, {"role": "user", "content": "a"}]
    prompt_diff.record("u", "m", turn1, TOOLS)
    prompt_diff.record(
        "u",
        "m",
        turn1 + [{"role": "assistant", "content": "b"}, {"role": "user", "content": "c"}],
        TOOLS,
    )
    assert "no difference before the shorter one ends" in _last(caplog)


def test_changed_system_prompt_is_named(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], TOOLS)
    prompt_diff.record(
        "u",
        "m",
        [{"role": "system", "content": "You are Talos!"}, {"role": "user", "content": "a"}],
        TOOLS,
    )
    assert "first difference in system" in _last(caplog)


def test_changed_tools_and_template_kwargs_are_named(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    msgs = [SYS, {"role": "user", "content": "a"}]
    prompt_diff.record("u", "m", msgs, TOOLS, {"reasoning_effort": "medium"})
    prompt_diff.record("u", "m", msgs, TOOLS + TOOLS, {"reasoning_effort": "medium"})
    assert "first difference in tools" in _last(caplog)
    prompt_diff.record("u", "m", msgs, TOOLS, {"reasoning_effort": "low"})
    assert "first difference in template kwargs" in _last(caplog)


def test_best_match_wins_and_models_are_separate(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    chat_a = [SYS, {"role": "user", "content": "chat A " * 50}]
    chat_b = [SYS, {"role": "user", "content": "chat B"}]
    prompt_diff.record("u", "m", chat_a, TOOLS)
    prompt_diff.record("u", "m", chat_b, TOOLS)
    prompt_diff.record("u", "m", chat_a + [{"role": "user", "content": "more"}], TOOLS)
    assert "no difference" in _last(caplog)
    prompt_diff.record("u", "other-model", chat_a, TOOLS)
    assert "first prompt since Talos start" in _last(caplog)


def test_after_a_restart_an_unchanged_head_is_confirmed(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], TOOLS)
    _restart()
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "other chat"}], TOOLS)
    assert "head identical to the last process's" in _last(caplog)


def test_after_a_restart_a_changed_head_is_located(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], TOOLS)
    _restart()
    tools = [{"type": "function", "function": {"name": "search_v2"}}]
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], tools)
    line = _last(caplog)
    assert "head differs from the last process's" in line
    assert "in tools at char" in line
    assert '"search_v2"' in line and '"search"' in line


def test_the_head_on_disk_holds_no_user_text(tmp_path):
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "geheime Frage"}], TOOLS)
    saved = (tmp_path / "prompt_heads.json").read_text(encoding="utf-8")
    assert "You are Talos." in saved
    assert "geheime Frage" not in saved


def test_a_changed_head_within_a_process_is_quoted(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "a"}], TOOLS)
    tools = [{"type": "function", "function": {"name": "search_v2"}}]
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "geheim"}], tools)
    line = _last(caplog)
    assert "first difference in tools" in line and '"search_v2"' in line


def test_a_difference_in_the_messages_is_never_quoted(caplog):
    caplog.set_level(logging.INFO, logger="src.prompt_diff")
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "erste Frage"}], TOOLS)
    prompt_diff.record("u", "m", [SYS, {"role": "user", "content": "zweite Frage"}], TOOLS)
    line = _last(caplog)
    assert "first difference in msg[1] user" in line
    assert "Frage" not in line
