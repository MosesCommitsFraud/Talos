"""query_sql result handling against a throwaway SQLite database."""

import asyncio
import json
import sqlite3

import pytest

from src import tool_implementations as ti


@pytest.fixture
def db(tmp_path, monkeypatch):
    path = tmp_path / "shop.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE kunden (id INTEGER PRIMARY KEY, name TEXT)")
    con.commit()
    url = f"sqlite:///{path.as_posix()}"
    monkeypatch.setattr(ti, "_sql_connections", lambda: [{"name": "shop", "_url": url}])
    yield con, url
    con.close()


def test_dialect_note_follows_the_connection_url(db):
    _, url = db
    assert "LIMIT n" in ti.sql_dialect_note({"_url": url})
    assert "TOP n" in ti.sql_dialect_note({"_url": "mssql+pymssql://u:p@h/db"})
    assert ti.sql_dialect_note({"_url": "oracle://u:p@h/db"}) == ""


def test_schema_action_alias_is_describe():
    assert ti._normalize_sql_action("schema", {}) == "describe"


async def test_narrow_long_results_stay_inline(db):
    con, _ = db
    con.executemany("INSERT INTO kunden (name) VALUES (?)", [(f"K{i}",) for i in range(300)])
    con.commit()
    out = await ti.do_query_sql(json.dumps({"query": "SELECT id, name FROM kunden"}))
    assert out["exit_code"] == 0
    assert "K299" in out["output"] and "written to" not in out["output"]


def _expand(listing: str) -> set:
    """Rebuild every table name from a compact listing (inverse of the format)."""
    import re

    names = set()
    lines = listing.splitlines()[1:]
    for line in lines:
        m = re.match(r"^(.*)<N> \(\d+\): (.*)$", line)
        if m:
            stem = m.group(1)
            for part in m.group(2).split(", "):
                lo, _, hi = part.partition("–")
                width = len(lo) if lo.startswith("0") and len(lo) > 1 else 0
                for n in range(int(lo), int(hi or lo) + 1):
                    names.add(stem + (str(n).zfill(width) if width else str(n)))
        elif line != "Other tables/views:":
            names.add(line)
    return names


def test_compact_table_list_is_lossless():
    names = (
        [f"dbo.ent{n}" for n in (200, 202, *range(244, 264), 561, 3002)]
        + [f"dbo.dim{n}" for n in range(1, 125)]
        + [f"sales.log_{y}" for y in (2023, 2024, 2025)]
        + [f"dbo.t{n:02d}" for n in range(1, 13)]  # zero-padded: t01…t12
        + ["dbo.t1", "dbo.t2", "dbo.entdef", "dbo.ACMETABS", "public.kunden", "x5"]
    )
    names = sorted(names)
    out = ti._compact_table_list(names)
    assert _expand(out) == set(names)
    assert "dbo.dim<N> (124): 1–124" in out
    assert len(out) < len("\n".join(names)) / 3


def test_short_listing_stays_plain():
    names = ["a1", "a2", "a3", "b"]
    assert ti._compact_table_list(names) == "a1\na2\na3\nb"


def test_table_pattern_filter():
    names = ["dbo.kunden_2024", "dbo.kunden_2025", "sales.Kunden_alt", "dbo.orders"]
    assert ti._filter_table_names(names, "kunden%") == names[:3]
    assert ti._filter_table_names(names, "dbo.%2025") == ["dbo.kunden_2025"]


async def test_list_tables_with_pattern(db):
    con, _ = db
    for y in (2023, 2024, 2025):
        con.execute(f"CREATE TABLE log_{y} (id INTEGER)")
    con.commit()
    out = await ti.do_query_sql(json.dumps({"action": "list_tables", "pattern": "%log%"}))
    assert out["exit_code"] == 0
    assert "log_2024" in out["output"] and "kunden" not in out["output"]


async def test_an_unknown_column_is_answered_with_the_real_columns(db):
    """Models guessed column names one failed query at a time (name_de for
    des_de, up to 11 failed queries in a turn of the model test)."""
    con, _ = db
    con.execute("CREATE TABLE ent323 (id323 INTEGER, no TEXT, des_de TEXT)")
    con.commit()
    out = await ti.do_query_sql(
        json.dumps(
            {"query": "SELECT k.name, e.name_de FROM kunden k JOIN ent323 e ON e.id323 = k.id"}
        )
    )
    assert out["exit_code"] == 1
    assert "Columns that exist" in out["error"]
    assert "ent323: id323, no, des_de" in out["error"]
    assert "kunden: id, name" in out["error"]


def test_a_reserved_word_as_alias_gets_the_bracket_hint():
    hint = ti._sql_error_hint("Incorrect syntax near the keyword 'Plan'.", "mssql")
    assert "[Plan]" in hint
    # A clause keyword is a structural slip, not a name.
    assert "brackets" not in ti._sql_error_hint(
        "Incorrect syntax near the keyword 'FROM'.", "mssql"
    )


def test_tables_of_a_query_leave_out_ctes():
    q = "WITH p AS (SELECT * FROM dbo.vccc25t02 x) SELECT * FROM p JOIN dbo.ent323 e ON 1=1"
    assert sorted(ti._sql_tables_in(q, "mssql")) == ["dbo.ent323", "dbo.vccc25t02"]


@pytest.fixture
def two_dbs(tmp_path, monkeypatch):
    conns = []
    for name, value in (("main", "A"), ("test", "B")):
        path = tmp_path / f"{name}.db"
        con = sqlite3.connect(path)
        con.execute("CREATE TABLE t (v TEXT)")
        con.execute("INSERT INTO t VALUES (?)", (value,))
        con.commit()
        con.close()
        conns.append({"name": name, "_url": f"sqlite:///{path.as_posix()}"})
    for conn in conns:
        conn.update(id=f"id-{conn['name']}", enabled=True)
    monkeypatch.setattr(
        "src.settings.get_setting",
        lambda key, default=None: conns if key == "sql_databases" else default,
    )
    monkeypatch.setattr(ti, "_LAST_SQL_DB", {})


async def test_without_database_the_first_one_is_used_and_named(two_dbs):
    """K5 model test: 24 calls failed only because "database" was missing."""
    out = await ti.do_query_sql(json.dumps({"query": "SELECT v FROM t"}), session_id="s1")
    assert out["exit_code"] == 0
    assert 'Ran on database "main" (the default; also available: test)' in out["output"]
    assert "A" in out["output"]


async def test_without_database_the_chat_keeps_its_last_one(two_dbs):
    await ti.do_query_sql(
        json.dumps({"query": "SELECT v FROM t", "database": "test"}), session_id="s1"
    )
    out = await ti.do_query_sql(json.dumps({"query": "SELECT v FROM t"}), session_id="s1")
    assert "used last in this chat" in out["output"] and "B" in out["output"]
    other = await ti.do_query_sql(json.dumps({"query": "SELECT v FROM t"}), session_id="s2")
    assert '"main"' in other["output"]


async def test_unknown_database_still_fails(two_dbs):
    out = await ti.do_query_sql(json.dumps({"query": "SELECT 1", "database": "nope"}))
    assert "Unknown database 'nope'" in out["error"]


@pytest.mark.asyncio
async def test_selected_database_is_isolated_across_turns(two_dbs):
    from src import db_memory, rag_mini
    from src.sql_target import sql_target

    async def turn(name, other, expected):
        token = sql_target.set(f"id-{name}")
        try:
            await asyncio.sleep(0)
            listed = await ti.do_query_sql('{"action":"list_databases"}')
            assert listed["output"].splitlines()[-1].startswith(name)
            assert other not in listed["output"]
            assert [c["name"] for c in db_memory._enabled_connections()] == [name]
            assert [c["name"] for c in rag_mini.connections()] == ["main", "test"]
            result = await ti.do_query_sql('{"query":"SELECT v FROM t"}')
            assert result["exit_code"] == 0 and expected in result["output"]
            denied = await ti.do_query_sql(json.dumps({"query": "SELECT 1", "database": other}))
            assert denied["exit_code"] == 1
        finally:
            sql_target.reset(token)

    await asyncio.gather(turn("test", "main", "B"), turn("main", "test", "A"))
    assert len(ti._sql_connections()) == 2


def test_removed_target_does_not_fall_back_to_env(two_dbs, monkeypatch):
    from src.sql_target import sql_target

    monkeypatch.setattr(ti, "_build_env_sql_url", lambda: ("sqlite://", None))
    token = sql_target.set("removed")
    try:
        assert ti._sql_connections() == []
        assert ti._build_external_sql_url()[0] is None
    finally:
        sql_target.reset(token)


def test_sql_server_boilerplate_is_dropped_from_errors():
    raw = (
        "(pymssql.exceptions.ProgrammingError) (207, b\"Invalid column name 'no'.DB-Lib error "
        "message 20018, severity 16:\nGeneral SQL Server error: Check messages from the SQL "
        'Server\n") [SQL: SELECT no FROM ent321] (Background on this error at: '
        "https://sqlalche.me/e/21/f405)"
    )
    clean = ti._clean_sql_error(raw)
    assert "DB-Lib" not in clean and "sqlalche.me" not in clean
    assert "Invalid column name 'no'." in clean and "[SQL: SELECT no FROM ent321]" in clean


def test_table_valued_functions_count_as_tables():
    q = "SELECT * FROM dbo.mAI_fn_finde_datenart(N'Absatz', NULL, NULL) f JOIN dbo.ent1 e ON 1=1"
    assert ti._sql_tables_in(q, "mssql") == ["dbo.mAI_fn_finde_datenart", "dbo.ent1"]
