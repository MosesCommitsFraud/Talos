"""A compressed tool output's full text also goes to the chat's workspace, where
read_file and grep reach it; without a workspace or file tools, nothing changes."""

import asyncio

from src import agent_loop, context_optimizer


def _compressed(text="x\n" * 20000):
    out = context_optimizer.optimize_tool_output(text, tool_name="api_call")
    assert context_optimizer.compressed_output_id(out)
    return out


SCHEMAS_WITH_FILES = [{"function": {"name": "read_file"}}, {"function": {"name": "bash"}}]


def test_the_marker_names_the_stored_id():
    out = _compressed()
    oid = context_optimizer.compressed_output_id(out)
    assert context_optimizer.get_stored_output(oid)["text"].startswith("x\n")
    assert context_optimizer.compressed_output_id("plain text") is None


def test_the_full_text_is_written_and_the_path_named(monkeypatch):
    import src.sandbox_client as sc

    writes = []

    async def fake_write(**kwargs):
        writes.append(kwargs)
        return {"exit_code": 0}

    monkeypatch.setattr(sc, "sandbox_enabled", lambda: True)
    monkeypatch.setattr(sc, "file_tool_in_sandbox", fake_write)
    out = _compressed()
    oid = context_optimizer.compressed_output_id(out)
    result = asyncio.run(agent_loop._spill_compressed_output(out, "anna", "s1", SCHEMAS_WITH_FILES))
    path = context_optimizer.spill_path(oid)
    assert writes and writes[0]["payload"]["path"] == path
    assert writes[0]["payload"]["content"].startswith("x\n")
    assert result.startswith(out) and f"`{path}`" in result


def test_nothing_changes_without_file_tools_or_workspace(monkeypatch):
    import src.sandbox_client as sc

    async def fail(**kwargs):
        raise AssertionError("must not write")

    monkeypatch.setattr(sc, "sandbox_enabled", lambda: True)
    monkeypatch.setattr(sc, "file_tool_in_sandbox", fail)
    out = _compressed()
    no_files = [{"function": {"name": "bash"}}]
    assert asyncio.run(agent_loop._spill_compressed_output(out, "anna", "s1", no_files)) == out
    assert (
        asyncio.run(agent_loop._spill_compressed_output(out, "anna", None, SCHEMAS_WITH_FILES))
        == out
    )
    plain = "short output"
    assert (
        asyncio.run(agent_loop._spill_compressed_output(plain, "anna", "s1", SCHEMAS_WITH_FILES))
        == plain
    )


def test_a_failed_write_keeps_the_output_as_it_was(monkeypatch):
    import src.sandbox_client as sc

    async def broken(**kwargs):
        raise RuntimeError("sandbox down")

    monkeypatch.setattr(sc, "sandbox_enabled", lambda: True)
    monkeypatch.setattr(sc, "file_tool_in_sandbox", broken)
    out = _compressed()
    assert (
        asyncio.run(agent_loop._spill_compressed_output(out, "anna", "s1", SCHEMAS_WITH_FILES))
        == out
    )
