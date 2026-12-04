"""Qwen's sampling profile follows what the admin pinned per model; the model
name only decides when nothing is pinned."""

from src import llm_core
from src import model_capabilities as mc


def _pin(monkeypatch, caps):
    monkeypatch.setattr(mc, "manual_capabilities", lambda url, model: dict(caps))


def test_the_pin_is_kept_and_junk_dropped():
    parsed = mc.parse_model_capabilities(
        {"a": {"sampling": "qwen"}, "b": {"sampling": "server"}, "c": {"sampling": "greedy"}}
    )
    assert parsed == {"a": {"sampling": "qwen"}, "b": {"sampling": "server"}}


def test_without_a_pin_the_name_decides(monkeypatch):
    _pin(monkeypatch, {})
    assert llm_core._uses_qwen_sampling("http://h:8000/v1", "qwen4-35b-a3b")
    assert not llm_core._uses_qwen_sampling("http://h:8000/v1", "inkling-2-mini")


def test_a_pinned_profile_overrules_the_name(monkeypatch):
    _pin(monkeypatch, {"sampling": "qwen"})
    assert llm_core._uses_qwen_sampling("http://h:8000/v1", "inkling-2-mini")
    _pin(monkeypatch, {"sampling": "server"})
    assert not llm_core._uses_qwen_sampling("http://h:8000/v1", "qwen4-35b-a3b")


def test_server_profile_sends_no_sampling_values(monkeypatch):
    _pin(monkeypatch, {"sampling": "server"})
    extras = llm_core._reasoning_payload_extras(
        "openai", "qwen4-35b-a3b", True, with_sampling=True, url="http://h:8000/v1"
    )
    assert "top_k" not in extras and "presence_penalty" not in extras
    _pin(monkeypatch, {"sampling": "qwen"})
    extras = llm_core._reasoning_payload_extras(
        "openai", "inkling-2-mini", False, with_sampling=True, url="http://h:8000/v1"
    )
    assert extras["presence_penalty"] == 1.5 and extras["top_k"] == 20


def test_passback_follows_the_pin_then_the_global_setting(monkeypatch):
    import src.settings as settings

    monkeypatch.setattr(
        settings,
        "get_setting",
        lambda key, default=None: False if key == "reasoning_passback" else default,
    )
    _pin(monkeypatch, {})
    assert not llm_core.passback_wanted("http://h:8000/v1", "qwen4-35b-a3b")
    _pin(monkeypatch, {"passback": True})
    assert llm_core.passback_wanted("http://h:8000/v1", "qwen4-35b-a3b")
    assert mc.parse_model_capabilities({"m": {"passback": "yes"}}) == {}
    assert mc.parse_model_capabilities({"m": {"passback": False}}) == {"m": {"passback": False}}
