"""Which speech server Talos uses: the model list, the RAG settings, the environment."""

import os

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from src import speech_model as sm

ENV = "http://env:1/v1/audio/transcriptions"
RAG = {"video_asr_url": "http://rag:2/v1/audio/transcriptions"}


@pytest.fixture
def world(monkeypatch, tmp_path):
    from core import database as db

    engine = create_engine(f"sqlite:///{(tmp_path / 't.db').as_posix()}")
    db.Base.metadata.create_all(engine)
    monkeypatch.setattr(db, "SessionLocal", sessionmaker(bind=engine))
    settings = {}
    monkeypatch.setattr("src.settings.get_setting", lambda k, d=None: settings.get(k, d))
    monkeypatch.setattr("src.settings.load_settings", lambda: dict(settings))
    monkeypatch.setattr("src.settings.save_settings", settings.update)
    monkeypatch.setattr("src.rag_config.global_config", lambda: settings.get("rag", {}))
    monkeypatch.setattr(sm, "served_models", lambda base: ["m"])
    monkeypatch.setattr(sm, "_exported", {})
    monkeypatch.setenv("VIDEO_ASR_URL", ENV)
    monkeypatch.setenv("VIDEO_ASR_MODEL", "")

    def add(ep_id, url, kind="speech", **kw):
        with db.SessionLocal() as s:
            s.add(db.ModelEndpoint(id=ep_id, name=ep_id, base_url=url, model_type=kind, **kw))
            s.commit()

    def rows():
        with db.SessionLocal() as s:
            return [(r.base_url, r.model_type) for r in s.query(db.ModelEndpoint).all()]

    return settings, add, rows


def test_without_an_entry_the_old_places_count(world):
    assert sm.speech_server({}) == (ENV, "")
    assert sm.speech_server(RAG)[0] == RAG["video_asr_url"]


def test_the_entry_in_the_model_list_wins(world):
    settings, add, _ = world
    add("chat", "http://chat:8000/v1", "llm")
    add("a", "http://a:3/v1")
    add("b", "http://b:4/v1", api_key="k")
    assert sm.speech_server({})[0] == "http://a:3/v1/audio/transcriptions"
    settings.update(speech_endpoint_id="b", speech_model="big")
    assert sm.speech_server(RAG) == ("http://b:4/v1/audio/transcriptions", "big")
    # a knowledge base with an address of its own keeps it
    assert sm.speech_server(RAG, rag=True)[0] == RAG["video_asr_url"]
    assert sm.auth_headers("http://b:4/v1") == {"Authorization": "Bearer k"}
    assert sm.auth_headers("http://a:3/v1") == {}


def test_one_that_is_switched_off_is_not_used(world):
    _, add, _ = world
    add("a", "http://a:3/v1", is_enabled=False)
    assert sm.speech_server({})[0] == ENV


def test_the_ingest_gets_it_and_the_environment_comes_back(world):
    sm.export_env({"video_asr_url": "http://a/v1/audio/transcriptions", "video_asr_model": "x"})
    assert (os.environ["VIDEO_ASR_URL"], os.environ["VIDEO_ASR_MODEL"]) == (
        "http://a/v1/audio/transcriptions",
        "x",
    )
    assert sm.speech_server({}) == (ENV, "")
    sm.export_env({})
    assert (os.environ["VIDEO_ASR_URL"], os.environ["VIDEO_ASR_MODEL"]) == (ENV, "")


def test_the_configured_server_enters_the_list_once(world):
    settings, _, rows = world
    sm.add_configured_server()
    assert rows() == [("http://env:1/v1", "speech")] and settings["speech_endpoint_added"]
    settings_before = dict(settings)
    sm.add_configured_server()
    assert len(rows()) == 1 and settings == settings_before


def test_the_ingest_worker_is_told_the_address(world):
    from src.rag_config import instance_config, lane_status

    _, add, _ = world
    os.environ["VIDEO_ASR_URL"] = ""
    assert lane_status({})["video_asr"]["active"] is False
    add("a", "http://a:3/v1")
    assert instance_config()["video_asr_url"] == "http://a:3/v1/audio/transcriptions"
    assert lane_status({})["video_asr"]["active"] is True
