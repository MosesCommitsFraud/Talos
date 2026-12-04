"""Measured model capabilities: vision and reasoning-effort probes, and the
admin-pinned values that override them (src/model_capabilities.py)."""

import httpx
import pytest

from src import model_capabilities as mc

CHAT = "http://10.0.0.5:8000/v1/chat/completions"


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    mc.clear_cache()
    # No database in these tests: no endpoint row, so no pinned values.
    monkeypatch.setattr(mc, "endpoint_record", lambda url: None)
    yield
    mc.clear_cache()


class FakeServer:
    """Routes httpx.get/post by URL suffix to small handler functions."""

    def __init__(self, monkeypatch):
        self.calls = []
        self.get_routes = {}
        self.post_routes = {}
        monkeypatch.setattr(mc.httpx, "get", self._get)
        monkeypatch.setattr(mc.httpx, "post", self._post)

    def _reply(self, method, url, result):
        request = httpx.Request(method, url)
        if isinstance(result, Exception):
            raise result
        status, body = result
        return httpx.Response(status, json=body, request=request)

    def _get(self, url, headers=None, timeout=None, verify=None):
        self.calls.append(("GET", url, None))
        for suffix, handler in self.get_routes.items():
            if url.endswith(suffix):
                return self._reply("GET", url, handler())
        return self._reply("GET", url, (404, {}))

    def _post(self, url, headers=None, json=None, timeout=None, verify=None):
        self.calls.append(("POST", url, json))
        for suffix, handler in self.post_routes.items():
            if url.endswith(suffix):
                return self._reply("POST", url, handler(json))
        return self._reply("POST", url, (404, {}))


@pytest.fixture
def server(monkeypatch):
    return FakeServer(monkeypatch)


def _has_image(payload):
    for msg in payload.get("messages") or []:
        content = msg.get("content")
        if isinstance(content, list) and any(b.get("type") == "image_url" for b in content):
            return True
    return False


# ---------------------------------------------------------------------------
# URLs
# ---------------------------------------------------------------------------


def test_api_root_and_chat_url():
    assert mc.api_root(CHAT) == "http://10.0.0.5:8000"
    assert mc.api_root("http://h:1234/v1") == "http://h:1234"
    assert mc.chat_completions_url("http://h:1234/v1") == "http://h:1234/v1/chat/completions"
    assert mc.chat_completions_url(CHAT) == CHAT


# ---------------------------------------------------------------------------
# Vision
# ---------------------------------------------------------------------------


def test_vision_accepted(server):
    server.post_routes["/chat/completions"] = lambda p: (200, {"choices": []})
    assert mc.probe_vision(CHAT, "m") is True


def test_vision_rejected_when_text_works(server):
    server.post_routes["/chat/completions"] = lambda p: (
        (400, {"error": "not a multimodal model"}) if _has_image(p) else (200, {"choices": []})
    )
    assert mc.probe_vision(CHAT, "m") is False


def test_vision_unclear_when_text_fails_too(server):
    server.post_routes["/chat/completions"] = lambda p: (400, {"error": "bad model"})
    assert mc.probe_vision(CHAT, "m") is None


def test_vision_unclear_when_endpoint_down(server):
    server.post_routes["/chat/completions"] = lambda p: httpx.ConnectError("down")
    assert mc.probe_vision(CHAT, "m") is None


def test_vision_unclear_on_auth_error(server):
    server.post_routes["/chat/completions"] = lambda p: (401, {"error": "key"})
    assert mc.probe_vision(CHAT, "m") is None


# ---------------------------------------------------------------------------
# Effort levels
# ---------------------------------------------------------------------------


def _tokenize_route(render):
    """A vLLM /tokenize stand-in: ``render(level)`` gives a token list for a
    level (None = no kwarg), or raises KeyError to simulate a template error."""

    def handler(payload):
        level = (payload.get("chat_template_kwargs") or {}).get("reasoning_effort")
        try:
            return 200, {"tokens": render(level)}
        except KeyError:
            return 400, {"error": "template error: unknown reasoning_effort"}

    return handler


def test_efforts_template_that_rejects_unknown_levels(server):
    # Qwen3.8-like: low/medium/xhigh, default medium, unknown values raise.
    levels = {None: [1, 2, 3], "low": [1, 9, 3], "medium": [1, 2, 3], "xhigh": [1, 7, 7, 3]}
    server.post_routes["/tokenize"] = _tokenize_route(lambda lv: levels[lv])
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result["efforts"] == ["low", "medium", "xhigh"]
    assert result["default"] == "medium"
    assert result["conclusive"] is True
    assert result["ambiguous_default"] is False


def test_efforts_aliases_collapse_to_one_level(server):
    # Qwen3.8 accepts "high" but renders it exactly like "xhigh".
    levels = {
        None: [1, 2, 3],
        "low": [1, 9, 3],
        "medium": [1, 2, 3],
        "high": [1, 7, 7, 3],
        "xhigh": [1, 7, 7, 3],
    }
    server.post_routes["/tokenize"] = _tokenize_route(lambda lv: levels[lv])
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result["efforts"] == ["low", "medium", "xhigh"]
    assert result["default"] == "medium"


def test_efforts_template_that_falls_back_to_default(server):
    # Qwen4-like if unknown values silently render as the default "high":
    # "high" can't be told apart from unknown names, so it's left off and
    # flagged for the admin to pin.
    default = [1, 5, 3]
    levels = {"low": [1, 4, 3], "xhigh": [1, 6, 6, 3]}
    server.post_routes["/tokenize"] = _tokenize_route(lambda lv: levels.get(lv, default))
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result["efforts"] == ["low", "xhigh"]
    assert result["default"] is None
    assert result["ambiguous_default"] is True


def test_efforts_template_with_literal_level(server):
    # A template that writes the value into the prompt: the sentinel renders
    # differently from everything, so every vocabulary level counts — and the
    # baseline matches none, so there is no detected default.
    def render(level):
        return [1, *str(level).encode(), 3]

    server.post_routes["/tokenize"] = _tokenize_route(render)
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result["efforts"] == list(mc.EFFORT_VOCABULARY)
    assert result["ambiguous_default"] is False


def test_efforts_template_without_the_knob(server):
    server.post_routes["/tokenize"] = _tokenize_route(lambda lv: [1, 2, 3])
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result == {
        "efforts": [],
        "default": None,
        "conclusive": True,
        "ambiguous_default": False,
    }


def test_efforts_fall_back_to_prompt_token_counts(server):
    # No /tokenize (not vLLM, or behind a proxy): prompt_tokens of a 1-token
    # completion. Unknown values raise like Qwen3.8.
    counts = {None: 20, "low": 18, "medium": 20, "xhigh": 25}

    def chat(payload):
        level = (payload.get("chat_template_kwargs") or {}).get("reasoning_effort")
        if level not in counts:
            return 400, {"error": "unknown level"}
        return 200, {"usage": {"prompt_tokens": counts[level]}}

    server.post_routes["/chat/completions"] = chat
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)  # /tokenize 404s
    assert result["efforts"] == ["low", "medium", "xhigh"]
    assert result["default"] == "medium"


def test_efforts_unreachable_is_inconclusive(server):
    server.post_routes["/tokenize"] = lambda p: httpx.ConnectError("down")
    server.post_routes["/chat/completions"] = lambda p: httpx.ConnectError("down")
    result = mc.probe_efforts(CHAT, "m", use_tokenize=True)
    assert result["efforts"] == []
    assert result["conclusive"] is False


# ---------------------------------------------------------------------------
# Pinned values win; the request path never waits on a probe
# ---------------------------------------------------------------------------


def test_parse_model_capabilities_drops_junk():
    raw = {
        "a": {
            "vision": True,
            "efforts": ["Low", "low", "bad level!", "high"],
            "effort_default": "high",
        },
        "b": {"vision": "yes", "efforts": "low"},
        "c": "not a dict",
        "d": {"efforts": [], "icon": "  qwen  "},
    }
    parsed = mc.parse_model_capabilities(raw)
    assert parsed["a"] == {"vision": True, "efforts": ["low", "high"], "effort_default": "high"}
    assert "b" not in parsed and "c" not in parsed
    assert parsed["d"] == {"efforts": [], "icon": "qwen"}
    assert mc.parse_model_capabilities("{not json") == {}


def test_pinned_values_win_over_measurement(monkeypatch, server):
    monkeypatch.setattr(
        mc,
        "endpoint_record",
        lambda url: {
            "id": "ep",
            "headers": {},
            "capabilities": {
                "m": {"vision": False, "efforts": ["fast", "deep"], "effort_default": "deep"}
            },
        },
    )
    server.post_routes["/chat/completions"] = lambda p: (200, {"choices": []})
    assert mc.vision_support(CHAT, "m") == (False, "manual")
    assert mc.effort_support(CHAT, "m") == {
        "efforts": ["fast", "deep"],
        "default": "deep",
        "source": "manual",
    }
    assert server.calls == []  # nothing was probed


def test_request_path_does_not_wait_on_a_probe(monkeypatch):
    started = []
    monkeypatch.setattr(mc, "may_probe", lambda url: True)
    monkeypatch.setattr(mc, "_measure_in_background", lambda u, m, h: started.append((u, m)))
    assert mc.effort_support(CHAT, "m", probe=False)["efforts"] == []
    assert started == [(CHAT, "m")]


def test_cached_measurement_feeds_the_request_path(monkeypatch, server):
    monkeypatch.setattr(mc, "may_probe", lambda url: True)
    monkeypatch.setattr(mc, "detect_server", lambda url, headers=None: {"kind": "vllm"})
    levels = {None: [1], "low": [2], "high": [1], "xhigh": [3]}
    server.post_routes["/tokenize"] = _tokenize_route(lambda lv: levels[lv])
    assert mc.effort_support(CHAT, "m")["efforts"] == ["low", "high", "xhigh"]
    server.calls.clear()
    cached = mc.effort_support(CHAT, "m", probe=False)
    assert cached == {"efforts": ["low", "high", "xhigh"], "default": "high", "source": "probe"}
    assert server.calls == []


def test_hosted_endpoints_are_not_probed(monkeypatch, server):
    monkeypatch.setattr(mc, "is_self_hosted", lambda url: False)
    assert mc.vision_support("https://api.example.com/v1/chat/completions", "m") == (
        None,
        "unknown",
    )
    assert server.calls == []


# ---------------------------------------------------------------------------
# Where an endpoint runs
# ---------------------------------------------------------------------------


def test_self_hosted_by_address(monkeypatch):
    monkeypatch.setattr("src.model_context._configured_endpoint_kind", lambda url: None)
    assert mc.is_self_hosted("http://192.168.10.91:8000/v1")
    assert mc.is_self_hosted("http://localhost:8000/v1")
    assert mc.is_self_hosted("http://100.101.102.103:8000/v1")  # tailnet

    def resolve(host, port):
        table = {"spark.intra": "192.168.10.91", "api.example.com": "93.184.216.34"}
        return [(None, None, None, "", (table[host], 0))]

    monkeypatch.setattr(mc.socket, "getaddrinfo", resolve)
    assert mc.is_self_hosted("http://spark.intra:8000/v1")
    assert not mc.is_self_hosted("https://api.example.com/v1")


def test_marked_api_endpoint_is_never_self_hosted(monkeypatch):
    monkeypatch.setattr("src.model_context._configured_endpoint_kind", lambda url: "api")
    assert not mc.is_self_hosted("http://192.168.10.91:8000/v1")


def test_detect_server_kinds(server):
    server.get_routes["/v1/models"] = lambda: (200, {"data": [{"id": "m", "owned_by": "vllm"}]})
    server.get_routes["/version"] = lambda: (200, {"version": "0.34.1"})
    assert mc.detect_server(CHAT) == {"kind": "vllm", "version": "0.34.1"}

    mc.clear_cache()
    server.get_routes["/v1/models"] = lambda: (200, {"data": [{"id": "a", "owned_by": "talos"}]})
    assert mc.detect_server(CHAT)["kind"] == "talos"
