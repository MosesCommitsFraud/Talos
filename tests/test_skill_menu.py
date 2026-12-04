"""One skill library, one way to load a skill: the list in the context names
every skill read_skill can load, shared and learned alike, and worker subagents
get the same list."""

import asyncio

from src import skill_menu, subagents, tool_implementations


def _fake_library(monkeypatch, shared, learned):
    monkeypatch.setattr(skill_menu, "shared_entries", lambda: list(shared))
    monkeypatch.setattr(skill_menu, "learned_entries", lambda owner: list(learned))


def test_one_list_for_shared_and_learned_skills(monkeypatch):
    _fake_library(
        monkeypatch,
        [{"name": "xlsx", "description": "Spreadsheets"}],
        [
            {"name": "monatsabschluss", "description": "Closing the month"},
            {"name": "xlsx", "description": "a learned duplicate"},
        ],
    )
    entries = skill_menu.menu_entries("anna")
    assert [e["name"] for e in entries] == ["monatsabschluss", "xlsx"]
    assert next(e for e in entries if e["name"] == "xlsx")["description"] == "Spreadsheets"

    text = skill_menu.menu_text(entries)
    assert "read_skill" in text
    assert "  - monatsabschluss: Closing the month" in text
    # Loaded by one tool only, and no command to follow a skill to the letter.
    assert "manage_skills" not in text and "browse_skills" not in text
    assert "EXACTLY" not in text


def test_no_skills_no_message(monkeypatch):
    _fake_library(monkeypatch, [], [])
    assert skill_menu.menu_message("anna") is None


def test_the_list_is_supplied_context_not_a_system_message(monkeypatch):
    _fake_library(monkeypatch, [{"name": "xlsx", "description": "Spreadsheets"}], [])
    msg = skill_menu.menu_message("anna")
    assert msg["role"] == "user"
    assert msg["metadata"]["source"] == skill_menu.SKILL_MENU_SOURCE


def test_read_skill_loads_a_learned_skill(monkeypatch):
    class FakeManager:
        def __init__(self, data_dir):
            pass

        def read_skill_md(self, name, owner=None):
            return "---\nname: monatsabschluss\n---\nStep 1" if owner == "anna" else None

        def read_skill_reference(self, name, path, owner=None):
            return None

        def record_use(self, name, owner=None):
            pass

    monkeypatch.setattr(
        skill_menu,
        "learned_entries",
        lambda owner: [{"name": "monatsabschluss", "description": "Closing the month"}],
    )
    import services.memory.skills as skills_store

    monkeypatch.setattr(skills_store, "SkillsManager", FakeManager)
    result = tool_implementations._read_learned_skill("monatsabschluss", "", "anna")
    assert "Step 1" in result["results"]
    assert tool_implementations.LOADED_SKILL_NOTE in result["results"]
    assert tool_implementations._read_learned_skill("unknown", "", "anna") is None


def test_unknown_skill_names_the_library(monkeypatch):
    _fake_library(monkeypatch, [], [{"name": "monatsabschluss", "description": ""}])
    monkeypatch.setattr(tool_implementations, "_read_learned_skill", lambda *a: None)
    result = asyncio.run(tool_implementations.do_read_skill('{"name": "nope"}', owner="anna"))
    assert result["exit_code"] == 1
    assert "monatsabschluss" in result["error"]


def test_worker_subagents_get_the_library_and_read_skill():
    assert "read_skill" in subagents.WORKER_TOOLS
    assert "read_skill" not in subagents.RESEARCH_TOOLS
    task = {"type": "worker", "prompt": "Build the report."}
    message = subagents._first_message(task, "job1", False, skill_menu="## Your skill library")
    assert "## Your skill library" in message
    research = subagents._first_message(
        {"type": "research", "prompt": "Find it."},
        "job2",
        False,
        skill_menu="## Your skill library",
    )
    assert "## Your skill library" not in research
