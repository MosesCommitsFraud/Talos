"""Brand icons for models without a mapping table (src/model_icons.py)."""

import json

import httpx
import pytest

from src import model_icons as mi


@pytest.fixture
def icons(tmp_path, monkeypatch):
    """An icon set with a few keys, and an empty data dir."""
    d = tmp_path / "model-icons"
    d.mkdir()
    keys = ["qwen", "claude", "anthropic", "deepseek", "mistral", "meta", "openai"]
    for k in keys:
        (d / f"{k}.svg").write_text('<svg fill="currentColor"/>')
    (d / "index.json").write_text(json.dumps({"keys": keys}))
    monkeypatch.setattr(mi, "ICON_DIRS", (str(d),))
    monkeypatch.setattr(mi, "STORE_DIR", str(tmp_path / "store"))
    monkeypatch.setattr(mi, "AVATAR_DIR", str(tmp_path / "store" / "avatars"))
    monkeypatch.setattr(mi, "UPLOAD_DIR", str(tmp_path / "store" / "uploads"))
    monkeypatch.setattr(mi, "_ORG_CACHE_FILE", str(tmp_path / "store" / "hf-orgs.json"))
    monkeypatch.setattr(mi, "_index", None)
    monkeypatch.setattr(mi, "_orgs", None)
    monkeypatch.setattr(mi, "_resolved", {})
    started = []
    monkeypatch.setattr(mi, "_resolve_in_background", lambda u, m: started.append(m))
    return started


def test_name_and_org_keys():
    assert mi.name_keys("/models/Qwen4-35B-A3B-NVFP4")[0] == "qwen"
    assert mi.name_keys("claude-sonnet-4-5")[:2] == ["claude", "sonnet"]
    assert "deepseek" in mi.org_keys("deepseek-ai")
    assert "mistral" in mi.org_keys("mistralai")
    assert "meta" in mi.org_keys("meta-llama")
    assert mi.host_keys("https://api.anthropic.com/v1") == ["anthropic"]
    assert mi.host_keys("http://192.168.10.91:8000/v1") == []


def test_icon_from_the_model_name(icons):
    url = "http://10.0.0.5:8000/v1/chat/completions"
    assert mi.icon_for(url, "qwen4-35b-a3b") == {
        "kind": "mask",
        "key": "qwen",
        "url": "/api/model-icons/brand/qwen",
    }
    assert icons == []  # nothing to look up


def test_openrouter_prefix_and_hosted_host(icons):
    assert (
        mi.icon_for("https://openrouter.ai/api/v1", "deepseek-ai/deepseek-r1")["key"] == "deepseek"
    )
    # Unknown name on a hosted API: the host brand while the lookup runs.
    icon = mi.icon_for("https://api.anthropic.com/v1/messages", "some-new-model")
    assert icon["key"] == "anthropic"
    assert icons == ["some-new-model"]


def test_unknown_self_hosted_model_waits_for_the_background(icons):
    assert mi.icon_for("http://10.0.0.5:8000/v1/chat/completions", "inkling-2-mini") is None
    assert icons == ["inkling-2-mini"]


def test_pinned_icon_wins(icons, tmp_path):
    url = "http://10.0.0.5:8000/v1/chat/completions"
    assert mi.icon_for(url, "qwen4", pinned="claude")["key"] == "claude"
    assert mi.icon_for(url, "qwen4", pinned="none") == {"kind": "none"}
    pinned = mi.save_upload(b"\x89PNG fake", "image/png")
    icon = mi.icon_for(url, "qwen4", pinned=pinned)
    assert icon["kind"] == "image" and icon["url"].endswith(pinned.split(":", 1)[1])
    # A pinned key the set doesn't have falls through to detection.
    assert mi.icon_for(url, "qwen4", pinned="nosuchbrand")["key"] == "qwen"


def test_upload_rejects_scripted_svg_and_big_files(icons):
    with pytest.raises(ValueError):
        mi.save_upload(b"<svg><script>alert(1)</script></svg>", "image/svg+xml")
    with pytest.raises(ValueError):
        mi.save_upload(b'<svg onload="x()"/>', "image/svg+xml")
    with pytest.raises(ValueError):
        mi.save_upload(b"x" * (300 * 1024), "image/png")
    with pytest.raises(ValueError):
        mi.save_upload(b"GIF89a", "image/gif")


def test_hf_lookup_follows_base_model(icons, monkeypatch):
    calls = []

    def fake_get(url, timeout=None, follow_redirects=None):
        calls.append(url)
        req = httpx.Request("GET", url)
        if "/api/models?search=" in url:
            return httpx.Response(200, json=[{"id": "someone/Qwen4-35B-A3B-NVFP4"}], request=req)
        if url.endswith("/api/models/someone/Qwen4-35B-A3B-NVFP4"):
            body = {"author": "someone", "cardData": {"base_model": ["Qwen/Qwen4-35B-A3B"]}}
            return httpx.Response(200, json=body, request=req)
        return httpx.Response(404, json={}, request=req)

    monkeypatch.setattr(mi.httpx, "get", fake_get)
    assert mi.lookup_hf_org("/models/Qwen4-35B-A3B-NVFP4") == "Qwen"
    # Cached on disk: no second search.
    calls.clear()
    assert mi.lookup_hf_org("/models/Qwen4-35B-A3B-NVFP4") == "Qwen"
    assert calls == []
    # A full HF id needs no lookup at all.
    assert mi.lookup_hf_org("deepseek-ai/DeepSeek-V4") == "deepseek-ai"


def test_avatar_only_from_huggingface(icons, monkeypatch):
    def fake_get(url, timeout=None, follow_redirects=None):
        req = httpx.Request("GET", url)
        if url.endswith("/api/organizations/evil/avatar"):
            return httpx.Response(
                200, json={"avatarUrl": "https://attacker.example/x.png"}, request=req
            )
        return httpx.Response(404, json={}, request=req)

    monkeypatch.setattr(mi.httpx, "get", fake_get)
    assert mi.fetch_avatar("evil") is None
    assert mi.fetch_avatar("../etc") is None
