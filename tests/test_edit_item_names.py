"""Find/replace items take old_string/new_string/replace_all everywhere (edit_file,
python/run_cell repairs, edit_document); the older names keep working."""

import json

# agent_loop first: importing tool_schemas on its own runs into the import
# cycle between it and the modules it pulls in.
from src import agent_loop, tool_schemas  # noqa: F401
from src.tool_execution import _parse_code_edits, normalize_edit_items


def _items_schema(tool):
    fn = next(
        t["function"] for t in tool_schemas.FUNCTION_TOOL_SCHEMAS if t["function"]["name"] == tool
    )
    return fn["parameters"]["properties"]["edits"]["items"]


def test_every_edit_list_offers_the_same_names():
    for tool in ("edit_file", "python", "run_cell", "edit_document"):
        items = _items_schema(tool)
        assert items["required"] == ["old_string", "new_string"], tool
        assert "target" not in items["properties"], tool


def test_new_and_old_names_reach_the_sandbox_in_its_shape():
    new = normalize_edit_items(
        [{"old_string": "a", "new_string": "b", "replace_all": True, "start_line": 3}]
    )
    old = normalize_edit_items([{"target": "a", "replacement": "b", "allow_multiple": True}])
    assert new == [{"start_line": 3, "target": "a", "replacement": "b", "allow_multiple": True}]
    assert old == [{"target": "a", "replacement": "b", "allow_multiple": True}]
    assert normalize_edit_items([{"find": "x", "replace": "y"}]) == [
        {"target": "x", "replacement": "y"}
    ]
    assert normalize_edit_items("not a list") == []


def test_python_repair_with_new_names():
    edits, code_id = _parse_code_edits(
        json.dumps({"edits": [{"old_string": "x = 1", "new_string": "x = 2"}], "code_id": "c1"})
    )
    assert edits == [{"target": "x = 1", "replacement": "x = 2"}]
    assert code_id == "c1"


def test_edit_document_accepts_both_names():
    for item in (
        {"old_string": "Hallo", "new_string": "Guten Tag"},
        {"find": "Hallo", "replace": "Guten Tag"},
    ):
        block = tool_schemas.function_call_to_tool_block(
            "edit_document", json.dumps({"edits": [item]})
        )
        assert "<<<FIND>>>\nHallo\n<<<REPLACE>>>\nGuten Tag\n<<<END>>>" in block.content
