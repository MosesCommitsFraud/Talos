"""Qwen's XML call format, written into the answer text instead of the native
channel, still runs as a tool call and does not reach the user as markup."""

import json

from src import agent_loop  # noqa: F401  (resolves the tool_schemas import cycle)
from src.tool_parsing import parse_tool_blocks, strip_tool_blocks

LEAKED = """Ich lese die Datei.
<tool_call>
<function=read_file>
<parameter=path>
reports/q3.md
</parameter>
<parameter=limit>
40
</parameter>
</function>
</tool_call>"""


def test_a_leaked_qwen_call_becomes_a_tool_call():
    blocks = parse_tool_blocks(LEAKED, allow_exec_fences=False)
    assert len(blocks) == 1
    assert blocks[0].tool_type == "read_file"
    assert "reports/q3.md" in blocks[0].content


def test_lists_and_booleans_keep_their_type_and_text_stays_text():
    text = """<tool_call>
<function=edit_file>
<parameter=path>
plan.md
</parameter>
<parameter=edits>
[{"old_string": "2026", "new_string": "2027"}]
</parameter>
<parameter=replace_all>
true
</parameter>
</function>
</tool_call>"""
    blocks = parse_tool_blocks(text, allow_exec_fences=False)
    assert len(blocks) == 1 and blocks[0].tool_type == "edit_file"
    args = json.loads(blocks[0].content)
    assert args["path"] == "plan.md"
    assert args["edits"] == [{"old_string": "2026", "new_string": "2027"}]
    assert args["replace_all"] is True


def test_a_bare_function_block_without_wrapper_is_recovered():
    text = "<function=web_search>\n<parameter=query>\nLeitzins EZB\n</parameter>\n</function>"
    blocks = parse_tool_blocks(text, allow_exec_fences=False)
    assert [b.tool_type for b in blocks] == ["web_search"]
    assert "Leitzins EZB" in blocks[0].content


def test_the_markup_is_not_shown_to_the_user():
    shown = strip_tool_blocks(LEAKED, allow_exec_fences=False)
    assert "Ich lese die Datei." in shown
    assert "<function=" not in shown and "<parameter=" not in shown


def test_prose_mentioning_the_format_is_left_alone():
    text = "Qwen schreibt Aufrufe als XML, etwa mit einem function-Tag."
    assert parse_tool_blocks(text, allow_exec_fences=False) == []
