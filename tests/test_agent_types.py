"""Subagent types defined as Markdown files in data/agents/ join research and
worker: offered in `delegate`, with their own instructions, tools and model."""

import json

import pytest

from src import (
    agent_loop,  # noqa: F401  (resolves the tool_schemas import cycle)
    agent_types,
    subagents,
)
from src.tool_schemas import FUNCTION_TOOL_SCHEMAS

ANALYST = """---
name: controlling-analyst
description: Answers questions on cost centres from the ERP database.
base: research
tools: query_sql, search_knowledge, bash
model: large
---
You work for the controlling team. Figures come from the ERP database.
"""

BUILDER = """---
name: report-builder
description: Builds the monthly report workbook.
base: worker
---
Use the house template.
"""


@pytest.fixture
def agents(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_types, "agents_dir", lambda: tmp_path)
    agent_types._cache.update({"sig": None, "types": {}})
    (tmp_path / "controlling-analyst.md").write_text(ANALYST, encoding="utf-8")
    (tmp_path / "report-builder.md").write_text(BUILDER, encoding="utf-8")
    (tmp_path / "broken.md").write_text("no frontmatter", encoding="utf-8")
    (tmp_path / "worker.md").write_text(
        "---\nname: worker\ndescription: x\n---\n", encoding="utf-8"
    )
    yield tmp_path
    agent_types._cache.update({"sig": None, "types": {}})


def test_types_are_read_and_bad_files_skipped(agents):
    types = agent_types.custom_types()
    assert sorted(types) == ["controlling-analyst", "report-builder"]
    analyst = types["controlling-analyst"]
    # bash is not a research tool, so it is dropped rather than granted.
    assert analyst["tools"] == frozenset({"query_sql", "search_knowledge"})
    assert analyst["model"] == "large"
    assert types["report-builder"]["tools"] == subagents.WORKER_TOOLS


def test_delegate_offers_them(agents):
    delegate = next(s for s in FUNCTION_TOOL_SCHEMAS if s["function"]["name"] == "delegate")
    patched = agent_types.delegate_schema(delegate)
    type_prop = patched["function"]["parameters"]["properties"]["tasks"]["items"]["properties"][
        "type"
    ]
    assert type_prop["enum"] == ["research", "worker", "controlling-analyst", "report-builder"]
    assert "Answers questions on cost centres" in type_prop["description"]
    # The shared schema itself is not modified.
    assert "controlling-analyst" not in json.dumps(delegate)


def test_without_files_the_schema_is_the_same_object(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_types, "agents_dir", lambda: tmp_path / "none")
    agent_types._cache.update({"sig": None, "types": {}})
    delegate = next(s for s in FUNCTION_TOOL_SCHEMAS if s["function"]["name"] == "delegate")
    assert agent_types.delegate_schema(delegate) is delegate


def test_a_task_of_a_custom_type_runs_with_its_role_and_model(agents):
    tasks = subagents.parse_tasks(
        {"tasks": [{"prompt": "Kosten Q3?", "type": "controlling-analyst"}]}
    )
    assert tasks[0]["type"] == "controlling-analyst" and tasks[0]["model"] == "large"
    message = subagents._first_message(tasks[0], "job1", False, skill_menu="## Your skill library")
    assert "You work for the controlling team." in message
    assert "## Your skill library" not in message  # no read_skill in its tools
    assert "working folder" not in message

    builder = subagents.parse_tasks({"tasks": [{"prompt": "Bericht", "type": "report-builder"}]})[0]
    message = subagents._first_message(builder, "job2", False, skill_menu="## Your skill library")
    assert "Use the house template." in message
    assert "## Your skill library" in message and "subagents/job2/" in message


def test_an_unknown_type_names_the_available_ones(agents):
    with pytest.raises(ValueError, match="controlling-analyst"):
        subagents.parse_tasks({"tasks": [{"prompt": "x", "type": "accountant"}]})
