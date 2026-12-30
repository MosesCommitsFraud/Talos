"""MCP tools an admin marks "always loaded" go out with full schemas in the core
tool list instead of behind find_tools/run_tool."""

from src import tool_catalog


def _schema(name):
    return {"type": "function", "function": {"name": name, "description": f"{name}. More."}}


def test_marked_mcp_tools_join_the_core_after_the_builtins(monkeypatch):
    builtins = [_schema("bash"), _schema("manage_settings")]
    mcp = [_schema("mcp__erp__orders"), _schema("mcp__erp__invoices"), _schema("mcp__wiki__page")]
    core, catalog = tool_catalog.split_tools(
        builtins, mcp, set(), always_loaded={"mcp__erp__orders", "mcp__erp__invoices"}
    )
    names = [s["function"]["name"] for s in core]
    assert names[:1] == ["bash"]
    assert names.index("mcp__erp__invoices") < names.index("mcp__erp__orders")
    assert "mcp__wiki__page" not in names
    assert {s["function"]["name"] for s in catalog} == {"manage_settings", "mcp__wiki__page"}


def test_hidden_tools_stay_out_even_when_marked():
    core, catalog = tool_catalog.split_tools(
        [], [_schema("mcp__erp__orders")], {"mcp__erp__orders"}, always_loaded={"mcp__erp__orders"}
    )
    assert core == [] and catalog == []


def test_without_marks_everything_mcp_stays_in_the_catalog():
    core, catalog = tool_catalog.split_tools(
        [_schema("bash")], [_schema("mcp__erp__orders")], set()
    )
    assert [s["function"]["name"] for s in catalog] == ["mcp__erp__orders"]
    assert "mcp__erp__orders" not in [s["function"]["name"] for s in core]


def test_the_setting_becomes_qualified_names(monkeypatch):
    import src.settings as settings

    monkeypatch.setattr(
        settings,
        "get_setting",
        lambda key, default=None: (
            {"erp": ["orders", "invoices"], "bad": "x", 3: ["y"]}
            if key == tool_catalog.ALWAYS_LOADED_SETTING
            else default
        ),
    )
    assert tool_catalog.always_loaded_mcp_tools() == {"mcp__erp__orders", "mcp__erp__invoices"}
