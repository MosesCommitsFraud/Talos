"""Skill editor's draft step (services/memory/skill_authoring.py and
POST /api/shared-skills/draft): brief → SKILL.md in the Talos layout."""

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services.memory import skill_authoring
from services.memory.shared_skills import parse_frontmatter

GOOD = """---
name: angebot-pruefen
description: "Prüft Lieferantenangebote. Use when a quote is attached. Do NOT use for orders."
---

# Angebot prüfen

## Vorgehen
1. Positionen lesen
"""


def test_brief_and_draft_reach_the_model_in_the_layout():
    msgs = skill_authoring.build_messages(
        {"goal": "Prüft Angebote", "steps": "Lesen\nVergleichen", "bogus": "x"},
        current="---\nname: a\ndescription: b\n---\nalt",
        instruction="kürzer",
        lang="de",
    )
    system, user = msgs[0]["content"], msgs[1]["content"]
    assert "## Vorgehen" in system and "## Fallstricke" in system and "German" in system
    assert "Prüft Angebote" in user and "Lesen\nVergleichen" in user
    assert "CURRENT SKILL.md" in user and "kürzer" in user
    assert "bogus" not in user
    en = skill_authoring.build_messages({"goal": "x"}, lang="en")[0]["content"]
    assert "## Procedure" in en and "English" in en


def test_nothing_to_draft_from_is_refused():
    with pytest.raises(ValueError):
        skill_authoring.build_messages({"goal": "  "}, current="", instruction="")


def test_reasoning_fences_and_echo_are_stripped():
    raw = (
        "<think>planning…</think>Here is the old one:\n---\nname: old\ndescription: x\n---\n"
        "old body\n\n```markdown\n" + GOOD + "```"
    )
    md = skill_authoring.extract_skill_md(raw)
    assert md.startswith("---\nname: angebot-pruefen")
    assert "planning" not in md and "```" not in md and "old body" not in md


def test_the_authors_name_is_kept():
    renamed = GOOD.replace("name: angebot-pruefen", "name: quote-checker")
    out = skill_authoring.force_name(renamed, "Angebot prüfen")
    assert parse_frontmatter(out)["name"] == "angebot-pruefen"  # as the editor shows it
    out = skill_authoring.force_name(renamed, "angebot-pruefen")
    assert parse_frontmatter(out)["name"] == "angebot-pruefen"
    no_name = "---\ndescription: x\n---\nbody"
    assert parse_frontmatter(skill_authoring.force_name(no_name, "neu"))["name"] == "neu"


def _fake_model(monkeypatch, answer):
    import src.endpoint_resolver as er
    import src.llm_core as llm

    seen = {}

    async def fake_call(url, model, messages, **kw):
        seen["messages"] = messages
        return answer

    monkeypatch.setattr(er, "resolve_endpoint", lambda *a, **k: ("http://m/v1", "m", {}))
    monkeypatch.setattr(llm, "llm_call_async", fake_call)
    return seen


def test_draft_validates_the_answer(monkeypatch):
    _fake_model(monkeypatch, "Sorry, I cannot help with that.")
    with pytest.raises(ValueError):
        asyncio.run(skill_authoring.draft_skill({"goal": "x"}))
    _fake_model(monkeypatch, GOOD.replace("angebot-pruefen", "other"))
    md = asyncio.run(skill_authoring.draft_skill({"goal": "x"}, current=GOOD))
    # Improving an existing skill keeps its name even when the brief has none.
    assert parse_frontmatter(md)["name"] == "angebot-pruefen"


def _client(monkeypatch, admin=True):
    from routes import shared_skills_routes

    monkeypatch.setattr(shared_skills_routes, "_is_admin", lambda request: admin)
    monkeypatch.setattr(shared_skills_routes, "get_current_user", lambda request: "anna")
    app = FastAPI()
    app.include_router(shared_skills_routes.setup_shared_skills_routes())
    return TestClient(app)


def test_draft_route_returns_the_skill_without_saving(monkeypatch):
    seen = _fake_model(monkeypatch, GOOD)
    saved = []
    from services.memory import shared_skills

    monkeypatch.setattr(shared_skills, "save_skill", lambda *a, **k: saved.append(a))
    r = _client(monkeypatch).post(
        "/api/shared-skills/draft",
        json={"brief": {"name": "angebot-pruefen", "goal": "Prüft Angebote"}, "lang": "en"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["content"].startswith("---\nname: angebot-pruefen")
    assert "## Procedure" in seen["messages"][0]["content"]
    assert saved == []


def test_draft_route_is_admin_only_and_needs_input(monkeypatch):
    _fake_model(monkeypatch, GOOD)
    assert (
        _client(monkeypatch, admin=False)
        .post("/api/shared-skills/draft", json={"brief": {"goal": "x"}})
        .status_code
        == 403
    )
    assert (
        _client(monkeypatch).post("/api/shared-skills/draft", json={"brief": {}}).status_code == 400
    )


# ── Trigger test ─────────────────────────────────────────────────────────────


def test_picked_name_reads_plain_and_wrapped_answers():
    names = {"angebot-pruefen", "weekly-summary"}
    assert skill_authoring._picked_name("angebot-pruefen", names) == "angebot-pruefen"
    assert skill_authoring._picked_name("`weekly-summary`.", names) == "weekly-summary"
    assert skill_authoring._picked_name("<think>hm</think>none", names) is None
    assert (
        skill_authoring._picked_name("I would load angebot-pruefen here.", names)
        == "angebot-pruefen"
    )


def test_trigger_test_scores_each_request(monkeypatch):
    from services.memory import shared_skills
    from src import endpoint_resolver, llm_core

    monkeypatch.setattr(
        shared_skills,
        "list_skills",
        lambda: [{"name": "weekly-summary", "description": "Weekly digest.", "enabled": True}],
    )
    monkeypatch.setattr(
        endpoint_resolver, "resolve_endpoint", lambda *a, **k: ("http://x", "m", {})
    )

    async def fake_call(url, model, messages, **kw):
        request = messages[-1]["content"].split("Request:\n", 1)[1]
        return "angebot-pruefen" if "Angebot" in request else "none"

    monkeypatch.setattr(llm_core, "llm_call_async", fake_call)
    results = asyncio.run(
        skill_authoring.test_triggers(
            "angebot-pruefen",
            "Prüft Angebote.",
            should=["prüf dieses Angebot", "fass die Woche zusammen"],
            should_not=["schreib eine Bestellung"],
        )
    )
    assert [r["ok"] for r in results] == [True, False, True]
    assert results[1]["picked"] is None


def test_trigger_test_needs_requests():
    with pytest.raises(ValueError):
        asyncio.run(skill_authoring.test_triggers("x", "desc", [], []))


def test_idea_research_uses_selected_model_and_filtered_sources(monkeypatch):
    from src import endpoint_resolver, llm_core, search_providers, web_search

    calls = []

    def resolve(endpoint_id, model, owner):
        assert (endpoint_id, model, owner) == ("mine", "local", "anna")
        return "http://local/v1", model, {}

    async def call(url, model, messages, **kwargs):
        assert model == "local" and url == "http://local/v1"
        calls.append(messages)
        return "Jira CSV documentation" if len(calls) == 1 else GOOD

    async def search(**kwargs):
        assert kwargs["query"] == "Jira CSV documentation"
        return {
            "max_results": 5,
            "payload": {
                "results": [
                    {"url": "https://docs.example/page", "title": "CSV", "content": "Fields"},
                    {"url": "https://blocked.example/", "content": "forbidden"},
                    {"url": "javascript:alert(1)"},
                ]
            },
        }

    monkeypatch.setattr(endpoint_resolver, "resolve_endpoint_by_id", resolve)
    monkeypatch.setattr(llm_core, "llm_call_async", call)
    monkeypatch.setattr(search_providers, "configured_provider", lambda: None)
    monkeypatch.setattr(web_search, "_searx_request", search)
    monkeypatch.setattr(web_search, "check_domain", lambda host, policy: host == "blocked.example")
    response = _client(monkeypatch).post(
        "/api/shared-skills/draft",
        json={
            "instruction": "Analyse Jira CSV for our team",
            "endpoint_id": "mine",
            "model": "local",
            "web_search": True,
        },
    )
    assert response.status_code == 200
    assert response.json()["research"]["sources"] == [
        {"url": "https://docs.example/page", "title": "CSV"}
    ]
    prompt = calls[1][1]["content"]
    assert "SKILL IDEA" in prompt and "Fields" in prompt
    assert "forbidden" not in prompt and "javascript:" not in prompt


@pytest.mark.parametrize(
    "enabled,query,status",
    [
        (False, "", None),
        (True, "NONE", "skipped"),
        (True, "a@b.com", "skipped"),
        (True, "Jira docs", "failed"),
    ],
)
def test_search_optional_and_failure_does_not_block_draft(monkeypatch, enabled, query, status):
    from src import llm_core, web_search

    _fake_model(monkeypatch, GOOD)
    queries = []
    replies = iter([query, GOOD] if enabled else [GOOD])

    async def call(*args, **kwargs):
        return next(replies)

    async def search(**kwargs):
        queries.append(kwargs["query"])
        return {"error": "offline"}

    monkeypatch.setattr(llm_core, "llm_call_async", call)
    monkeypatch.setattr(web_search, "search", search)
    result = (
        _client(monkeypatch)
        .post(
            "/api/shared-skills/draft",
            json={
                "instruction": "Jira report",
                "web_search": enabled,
            },
        )
        .json()
    )
    assert result["content"].strip() == GOOD.strip()
    assert (result["research"] or {}).get("status") == status
    assert queries == ([query] if status == "failed" else [])


def test_missing_selected_model_never_falls_back_to_default(monkeypatch):
    from src import endpoint_resolver

    seen = _fake_model(monkeypatch, GOOD)
    monkeypatch.setattr(endpoint_resolver, "resolve_endpoint_by_id", lambda *a, **k: None)
    response = _client(monkeypatch).post(
        "/api/shared-skills/draft",
        json={
            "instruction": "Jira report",
            "endpoint_id": "gone",
            "model": "local",
        },
    )
    assert response.status_code == 400
    assert not seen
