"""Language guard (src/language_guard.py): stray-script lines in an answer are
found by script, repaired by the helper model, and only safe rewrites are used."""

import json

import pytest

from src import language_guard as lg

ANSWER = (
    "## Ergebnis\n"
    "Die Abweichung beträgt 12,5 % und ist Рот markiert.\n"
    "Der Umsatz stieg um 3.200 € 明显 im März.\n"
    "```python\nprint('Привет')\n```\n"
    "Formel: Δ = Ist − Plan, σ bleibt gleich.\n"
    "Siehe `имя_переменной` und https://example.org/путь"
)


def test_only_prose_lines_with_a_foreign_script_are_flagged():
    lines = lg.stray_lines(ANSWER, "Wie hoch ist die Abweichung?")
    assert lines == [
        "Die Abweichung beträgt 12,5 % und ist Рот markiert.",
        "Der Umsatz stieg um 3.200 € 明显 im März.",
    ]


def test_a_script_the_user_writes_in_is_not_foreign():
    assert lg.stray_lines("Это ответ на русском.", "Привет, как дела?") == []
    assert lg.stray_lines("北京 heißt Peking.", "Was heißt 北京?") == []


@pytest.fixture
def helper(monkeypatch):
    calls = []
    reply = {"lines": []}

    def fake_call(url, model, messages, **kw):
        calls.append(json.loads(messages[1]["content"])["lines"])
        return json.dumps(reply)

    monkeypatch.setattr(lg, "enabled", lambda: True)
    monkeypatch.setattr("src.llm_core.llm_call", fake_call)
    return calls, reply


def test_repairs_are_used_only_when_safe(helper):
    calls, reply = helper
    reply["lines"] = [
        "Die Abweichung beträgt 12,5 % und ist rot markiert.",
        "Der Umsatz stieg um 3.900 € deutlich im März.",  # number changed: rejected
    ]
    patches = lg.repair_patches(ANSWER, "Frage", endpoint=("http://x", "m", None))
    assert calls and len(calls[0]) == 2
    assert patches == [
        (
            "Die Abweichung beträgt 12,5 % und ist Рот markiert.",
            "Die Abweichung beträgt 12,5 % und ist rot markiert.",
        )
    ]


def test_a_rewrite_that_keeps_the_stray_script_is_dropped(helper):
    _, reply = helper
    reply["lines"] = ["Die Abweichung beträgt 12,5 % und ist Рот markiert!", "x"]
    assert lg.repair_patches(ANSWER, "Frage", endpoint=("http://x", "m", None)) == []


def test_clean_answers_never_reach_the_helper(helper):
    calls, _ = helper
    assert (
        lg.repair_patches("Alles auf Deutsch, Δ inklusive.", "Frage", endpoint=("u", "m", None))
        == []
    )
    assert calls == []


def test_a_failing_helper_leaves_the_answer_alone(monkeypatch):
    monkeypatch.setattr(lg, "enabled", lambda: True)

    def boom(*a, **k):
        raise RuntimeError("down")

    monkeypatch.setattr("src.llm_core.llm_call", boom)
    assert lg.repair_patches(ANSWER, "Frage", endpoint=("http://x", "m", None)) == []


def test_switched_off(monkeypatch):
    monkeypatch.setattr(lg, "enabled", lambda: False)
    assert lg.repair_patches(ANSWER, "Frage", endpoint=("http://x", "m", None)) == []
