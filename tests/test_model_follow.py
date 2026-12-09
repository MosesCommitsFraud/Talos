"""A saved model name follows the model its endpoint serves now
(src/model_follow.py)."""

import json
from types import SimpleNamespace

import pytest

from src import model_follow as mf


def _ep(cached=None, hidden=None, pinned=None, model_type="llm", base="http://spark:8000/v1"):
    return SimpleNamespace(
        id="ep1",
        base_url=base,
        api_key=None,
        model_type=model_type,
        cached_models=json.dumps(cached) if cached is not None else None,
        hidden_models=json.dumps(hidden) if hidden is not None else None,
        pinned_models=json.dumps(pinned) if pinned is not None else None,
    )


@pytest.fixture(autouse=True)
def _local(monkeypatch):
    monkeypatch.setattr(mf, "_self_hosted", lambda url: True)
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: None)
    mf.clear_live_cache()


def test_served_model_is_kept():
    assert mf.follow_model(_ep(["inkling-2-mini"]), "inkling-2-mini") == "inkling-2-mini"


def test_pinned_model_counts_as_served():
    ep = _ep(["qwen4-35b-a3b"], pinned=["my-deployment"])
    assert mf.follow_model(ep, "my-deployment") == "my-deployment"


def test_renamed_model_follows_the_only_chat_model(monkeypatch):
    # Cache still has the old name; the live list has the new one.
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["qwen4-35b-a3b"])
    assert mf.follow_model(_ep(["inkling-2-mini"]), "inkling-2-mini") == "qwen4-35b-a3b"


def test_follows_from_refreshed_cache_when_server_unreachable():
    # The background refresh already saw the new model; the live fetch fails.
    assert mf.follow_model(_ep(["qwen4-35b-a3b"]), "inkling-2-mini") == "qwen4-35b-a3b"


def test_embedding_models_are_not_candidates(monkeypatch):
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["text-embedding-x", "qwen4-35b-a3b"])
    assert mf.follow_model(_ep([]), "inkling-2-mini") == "qwen4-35b-a3b"


def test_no_guess_among_several_chat_models(monkeypatch):
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["model-a", "model-b"])
    assert mf.follow_model(_ep(["old"]), "old") is None


def test_unknown_list_means_no_decision():
    assert mf.follow_model(_ep(None), "inkling-2-mini") is None


def test_live_list_with_old_name_keeps_it(monkeypatch):
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["model-a", "old"])
    assert mf.follow_model(_ep(["model-a"]), "old") == "old"


def test_hidden_model_is_not_a_rename(monkeypatch):
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["new"])
    assert mf.follow_model(_ep(["old", "new"], hidden=["old"]), "old") is None


def test_hosted_api_never_follows(monkeypatch):
    monkeypatch.setattr(mf, "_self_hosted", lambda url: False)
    monkeypatch.setattr(mf, "_fetch_live", lambda ep: ["gpt-x"])
    assert mf.follow_model(_ep(["gpt-x"]), "unlisted-deployment") is None


def test_image_endpoint_is_left_alone():
    assert mf.follow_model(_ep(["flux"], model_type="image"), "old") is None


def test_empty_model_is_left_to_callers():
    assert mf.follow_model(_ep(["qwen4"]), "") is None


def test_live_fetch_is_throttled(monkeypatch):
    calls = []

    class _Resp:
        is_success = True

        def json(self):
            calls.append(1)
            return {"data": [{"id": "qwen4"}]}

    monkeypatch.undo()
    monkeypatch.setattr(mf, "_self_hosted", lambda url: True)
    monkeypatch.setattr(mf.httpx, "get", lambda *a, **kw: _Resp())
    monkeypatch.setattr(mf, "_store_cached_models", lambda ep_id, ids: None)
    mf.clear_live_cache()
    ep = _ep(["old"])
    assert mf.follow_model(ep, "old") == "qwen4"
    assert mf.follow_model(ep, "old") == "qwen4"
    assert len(calls) == 1
