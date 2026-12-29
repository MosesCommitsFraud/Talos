"""The speech server says which model it has; no name is built in."""

import httpx
import pytest

from src import speech_model as sm

URL = "http://asr:8003/v1/audio/transcriptions"


@pytest.fixture
def server(monkeypatch):
    """What the server names, which of them transcribe, and what it was asked."""
    state = {"models": ["one"], "speech": {"one"}, "asked": []}

    def get(url, **_):
        state["asked"].append(url)
        if state["models"] is None:
            raise httpx.ConnectError("down")
        return httpx.Response(200, json={"data": [{"id": m} for m in state["models"]]})

    def post(url, files, data, **_):
        assert files["file"][1].startswith(b"RIFF")
        state["asked"].append(data["model"])
        return httpx.Response(200 if data["model"] in state["speech"] else 400, json={"text": ""})

    monkeypatch.setattr(sm.httpx, "get", get)
    monkeypatch.setattr(sm.httpx, "post", post)
    monkeypatch.setattr(sm, "_served", {})
    monkeypatch.setattr(sm, "_found", {})
    monkeypatch.delenv("VIDEO_ASR_MODEL", raising=False)
    return state


def test_a_swapped_model_is_noticed(server, monkeypatch):
    assert sm.speech_model(URL) == "one"
    assert sm.speech_model(URL) == "one"
    assert server["asked"] == ["http://asr:8003/v1/models"]  # not for every recording
    server["models"] = ["two"]
    monkeypatch.setattr(sm, "_TTL_S", 0.0)
    assert sm.speech_model(URL) == "two"


def test_a_name_set_by_hand_counts_while_the_server_has_it(server, monkeypatch):
    server["models"] = ["one", "two"]
    monkeypatch.setenv("VIDEO_ASR_MODEL", "two")
    assert sm.speech_model(URL) == "two"
    monkeypatch.setenv("VIDEO_ASR_MODEL", "gone")
    assert sm.speech_model(URL) == "one"


def test_among_several_the_one_that_listens(server):
    server["models"], server["speech"] = ["chat", "embed", "ears"], {"ears"}
    assert sm.speech_model(URL) == "ears"
    asked = len(server["asked"])
    assert sm.speech_model(URL) == "ears" and len(server["asked"]) == asked


def test_without_an_answer_the_set_name_is_all_there_is(server):
    server["models"] = None
    assert sm.speech_model(URL) == ""
    assert sm.speech_model(URL, "mine") == "mine"
    # services/video_asr has no list of models
    server["asked"].clear()
    assert sm.speech_model("http://asr:8003/transcribe") == "" and server["asked"] == []
