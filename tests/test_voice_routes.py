"""The mic uses the speech model, and the Whisper sidecar only without one."""

import pytest

from routes import voice_routes as vr

URL = "http://asr:8003/v1/audio/transcriptions"


@pytest.fixture
def setup(monkeypatch):
    state = {"cfg": {}, "models": ["m"], "sidecar": True}
    monkeypatch.setattr("src.rag_config.global_config", lambda: state["cfg"])
    monkeypatch.setattr("src.speech_model.served_models", lambda base: state["models"])
    monkeypatch.setattr(vr, "voice_streaming_available", lambda: state["sidecar"])
    monkeypatch.setattr(vr, "_speech_cache", (0.0, "", False))
    monkeypatch.setattr(vr, "_HEALTH_TTL_S", 0.0)
    monkeypatch.delenv("VIDEO_ASR_URL", raising=False)
    return state


def test_the_speech_model_goes_first(setup, monkeypatch):
    monkeypatch.setenv("VIDEO_ASR_URL", URL)
    assert vr.voice_capabilities() == {"voice": True, "voice_streaming": False}


def test_an_address_from_the_settings_is_enough(setup):
    setup.update(cfg={"video_asr_url": URL}, sidecar=False)
    assert vr.voice_capabilities() == {"voice": True, "voice_streaming": False}


def test_the_sidecar_steps_in_while_the_server_is_down(setup, monkeypatch):
    monkeypatch.setenv("VIDEO_ASR_URL", URL)
    setup["models"] = []
    assert vr.voice_capabilities() == {"voice": True, "voice_streaming": True}
    setup["sidecar"] = False
    assert vr.voice_capabilities() == {"voice": False, "voice_streaming": False}
