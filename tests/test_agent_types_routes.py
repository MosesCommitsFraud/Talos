"""Admin API for subagent types: list, save (checked like the loader), delete."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routes import agent_types_routes
from src import (
    agent_loop,  # noqa: F401  (resolves the tool_schemas import cycle)
    agent_types,
)

GOOD = """---
name: controlling-analyst
description: Answers questions on cost centres.
tools: query_sql, bash
---
You work for the controlling team.
"""


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_types, "agents_dir", lambda: tmp_path)
    monkeypatch.setattr(agent_types_routes, "require_admin", lambda request: None)
    agent_types._cache.update({"sig": None, "types": {}})
    app = FastAPI()
    app.include_router(agent_types_routes.setup_agent_types_routes())
    yield TestClient(app), tmp_path
    agent_types._cache.update({"sig": None, "types": {}})


def test_save_list_delete(client):
    c, folder = client
    r = c.put("/api/agent-types/controlling-analyst", json={"content": GOOD})
    assert r.status_code == 200
    # bash is not a research tool and is left out.
    assert r.json()["tools"] == ["query_sql"]
    assert (folder / "controlling-analyst.md").read_text(encoding="utf-8") == GOOD

    listing = c.get("/api/agent-types").json()
    assert [t["name"] for t in listing["types"]] == ["controlling-analyst"]
    assert listing["types"][0]["loaded"] is True
    assert "{name}" in listing["template"]
    assert "query_sql" in listing["tools"]["research"]

    assert c.delete("/api/agent-types/controlling-analyst").status_code == 200
    assert not (folder / "controlling-analyst.md").exists()
    assert c.delete("/api/agent-types/controlling-analyst").status_code == 404


def test_what_the_loader_would_skip_is_refused(client):
    c, folder = client
    assert c.put("/api/agent-types/x", json={"content": "no frontmatter"}).status_code == 400
    other = GOOD.replace("name: controlling-analyst", "name: someone-else")
    assert c.put("/api/agent-types/controlling-analyst", json={"content": other}).status_code == 400
    assert c.put("/api/agent-types/worker", json={"content": GOOD}).status_code == 400
    assert c.put("/api/agent-types/Bad Name", json={"content": GOOD}).status_code == 400
    assert list(folder.iterdir()) == []


def test_a_broken_file_is_listed_as_not_loaded(client):
    c, folder = client
    (folder / "half.md").write_text("---\nname: half\n---\n", encoding="utf-8")
    row = c.get("/api/agent-types").json()["types"][0]
    assert row["name"] == "half" and row["loaded"] is False and row["error"]
