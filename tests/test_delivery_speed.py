"""What keeps the app quick for everyone: compressed delivery, updates that carry
only what is new, and lookups and writes that are not repeated per message."""

import asyncio
import gzip
import json
import os
import sqlite3

import httpx
import pytest
from starlette.applications import Starlette
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Mount, Route

from core.compression import CompressionMiddleware, PrecompressedStatic, accepted_encodings
from src import model_context
from src.doc_stream import DocDeltas

BIG = {"rows": ["value"] * 1000}


def _get(app, path, headers=None):
    async def go():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            request = client.build_request("GET", path, headers={"accept-encoding": "identity"})
            request.headers.update(headers or {})
            response = await client.send(request, stream=True)
            raw = b"".join([part async for part in response.aiter_raw()])
            await response.aclose()
            return response, raw

    return asyncio.run(go())


# ---- compression ---------------------------------------------------------


def _app():
    async def big(request):
        return JSONResponse(BIG)

    async def small(request):
        return JSONResponse({"ok": True})

    async def image(request):
        return Response(b"x" * 5000, media_type="image/png")

    async def events(request):
        async def gen():
            for i in range(3):
                yield f"data: {i}{'x' * 2000}\n\n"

        return StreamingResponse(gen(), media_type="text/event-stream")

    async def one_event(request):
        return Response("data: " + "x" * 5000, media_type="text/event-stream")

    app = Starlette(
        routes=[
            Route("/big", big),
            Route("/small", small),
            Route("/image", image),
            Route("/events", events),
            Route("/one-event", one_event),
        ]
    )
    app.add_middleware(CompressionMiddleware)
    return app


def test_large_json_is_gzipped_and_unchanged():
    response, raw = _get(_app(), "/big", {"accept-encoding": "gzip, br"})
    assert response.headers["content-encoding"] == "gzip"
    assert int(response.headers["content-length"]) == len(raw)
    assert "accept-encoding" in response.headers["vary"].lower()
    assert json.loads(gzip.decompress(raw)) == BIG


@pytest.mark.parametrize("path", ["/small", "/image", "/events", "/one-event"])
def test_small_binary_and_streamed_answers_stay_as_they_are(path):
    response, _ = _get(_app(), path, {"accept-encoding": "gzip"})
    assert "content-encoding" not in response.headers


def test_no_compression_for_clients_that_do_not_ask():
    response, raw = _get(_app(), "/big")
    assert "content-encoding" not in response.headers
    assert json.loads(raw) == BIG


def test_refused_encodings_are_not_used():
    assert accepted_encodings("br;q=1.0, gzip;q=0, zstd; q=0.0, deflate;q=0.5") == {"br", "deflate"}


def test_prebuilt_files_are_served_with_the_type_of_the_original(tmp_path):
    (tmp_path / "app.js").write_bytes(b"plain")
    (tmp_path / "app.js.br").write_bytes(b"as-brotli")
    (tmp_path / "app.js.gz").write_bytes(b"as-gzip")
    (tmp_path / "logo.png").write_bytes(b"png")
    app = Starlette(routes=[Mount("/assets", PrecompressedStatic(directory=tmp_path))])

    response, raw = _get(app, "/assets/app.js", {"accept-encoding": "gzip, br"})
    assert raw == b"as-brotli"
    assert response.headers["content-encoding"] == "br"
    assert "javascript" in response.headers["content-type"]

    response, raw = _get(app, "/assets/app.js", {"accept-encoding": "gzip"})
    assert (raw, response.headers["content-encoding"]) == (b"as-gzip", "gzip")

    response, raw = _get(app, "/assets/app.js")
    assert raw == b"plain" and "content-encoding" not in response.headers

    response, raw = _get(app, "/assets/logo.png", {"accept-encoding": "br"})
    assert raw == b"png" and "content-encoding" not in response.headers


# ---- live document text --------------------------------------------------


def _replay(events):
    text = ""
    for event in events:
        text = text + event["append"] if "append" in event else event["content"]
    return text


def test_document_updates_carry_only_what_is_new():
    deltas = DocDeltas(interval=0)
    full = "Zeile mit Umlaut ä und 😀.\n" * 400
    events = [e for i in range(1, len(full) + 1) if (e := deltas.event(full[:i]))]
    assert _replay(events) == full
    assert sum(len(json.dumps(e)) for e in events) < 100 * len(full)
    assert all("append" in e for e in events)


def test_document_text_that_changed_further_back_is_replaced():
    deltas = DocDeltas(interval=0)
    events = [deltas.event("a\\u00"), deltas.event("aé fertig")]
    assert "content" in events[1]
    assert _replay(events) == "aé fertig"


def test_document_updates_are_spaced_out_and_restart_per_document():
    deltas = DocDeltas(interval=60)
    assert deltas.due()
    deltas.event("eins")
    assert not deltas.due()
    deltas.reset()
    assert deltas.due()
    assert deltas.event("x") == {"type": "doc_stream_delta", "append": "x"}


# ---- context window lookup -----------------------------------------------


class _Answer:
    def __init__(self, status_code, data):
        self.status_code = status_code
        self.is_success = status_code == 200
        self._data = data

    def json(self):
        return self._data


@pytest.fixture
def model_server(monkeypatch):
    calls = []
    state = {"length": 32768, "now": 1000.0}

    def get(url, timeout=None):
        calls.append(url)
        if url.endswith("/slots"):
            return _Answer(404, None)
        if state["length"] is None:
            raise httpx.ConnectError("down")
        return _Answer(200, {"data": [{"id": "own-model", "max_model_len": state["length"]}]})

    monkeypatch.setattr(model_context.httpx, "get", get)
    monkeypatch.setattr(model_context.time, "monotonic", lambda: state["now"])
    monkeypatch.setattr(model_context, "_configured_endpoint_kind", lambda url: None)
    monkeypatch.setattr(model_context, "_local_cache", {})
    monkeypatch.setattr(model_context, "_no_slots_until", {})
    return state, calls


URL = "http://192.168.1.5:8000/v1/chat/completions"


def test_local_context_length_is_asked_once_a_minute(model_server):
    state, calls = model_server
    assert [model_context.get_context_length(URL, "own-model") for _ in range(5)] == [32768] * 5
    assert len(calls) == 2  # /slots and /models, once

    state["length"] = 65536  # restarted with a larger window
    state["now"] += 61
    assert model_context.get_context_length(URL, "own-model") == 65536
    assert len([c for c in calls if c.endswith("/slots")]) == 1


def test_failed_lookup_is_retried_soon(model_server):
    state, _ = model_server
    state["length"] = None
    assert model_context.get_context_length(URL, "own-model") == model_context.DEFAULT_CONTEXT
    state["length"] = 40000
    state["now"] += 11
    assert model_context.get_context_length(URL, "own-model") == 40000


# ---- app database --------------------------------------------------------


def _pragmas(tmp_path, monkeypatch, mode):
    from core.database import set_app_db_pragmas

    if mode:
        monkeypatch.setenv("SQLITE_JOURNAL_MODE", mode)
    else:
        monkeypatch.delenv("SQLITE_JOURNAL_MODE", raising=False)
    conn = sqlite3.connect(tmp_path / "app.db")
    try:
        set_app_db_pragmas(conn, None)
        read = lambda name: conn.execute(f"PRAGMA {name}").fetchone()[0]  # noqa: E731
        return read("journal_mode"), read("synchronous"), read("busy_timeout")
    finally:
        conn.close()


def test_app_database_uses_wal(tmp_path, monkeypatch):
    assert _pragmas(tmp_path, monkeypatch, None) == ("wal", 1, 10000)


def test_wal_can_be_turned_off(tmp_path, monkeypatch):
    assert _pragmas(tmp_path, monkeypatch, "delete") == ("delete", 2, 10000)
    # Anything else never reaches the statement.
    assert _pragmas(tmp_path, monkeypatch, "x; DROP TABLE users")[0] == "wal"


def test_reading_a_chat_writes_its_timestamp_once_a_minute(monkeypatch):
    from core import session_manager as sm

    opened = []

    class _Db:
        def query(self, *a):
            opened.append(1)
            return self

        def filter(self, *a):
            return self

        def first(self):
            return None

        def close(self):
            pass

    now = {"t": 50.0}
    monkeypatch.setattr(sm, "SessionLocal", _Db)
    monkeypatch.setattr(sm.time, "monotonic", lambda: now["t"])
    manager = sm.SessionManager.__new__(sm.SessionManager)
    manager._touched = {}
    for _ in range(4):
        manager._touch_session("a")
    manager._touch_session("b")
    assert len(opened) == 2
    now["t"] += sm.TOUCH_INTERVAL_SECONDS + 1
    manager._touch_session("a")
    assert len(opened) == 3


# ---- chats with images ---------------------------------------------------


def test_history_sends_text_not_the_inline_images():
    from routes.history_routes import _text_for_client

    parts = [
        {"type": "text", "text": "Was ist das?"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + "A" * 9000}},
    ]
    assert _text_for_client(parts) == "Was ist das?"
    assert _text_for_client("nur Text") == "nur Text"
    assert _text_for_client([parts[1]]) == ""


def test_the_web_build_compresses_its_assets():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    package = os.path.join(root, "web", "package.json")
    if not os.path.exists(package):
        pytest.skip("the image has no web sources")
    with open(package, encoding="utf-8") as f:
        assert "compress-dist" in json.load(f)["scripts"]["build"]
