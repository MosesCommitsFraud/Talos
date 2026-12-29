"""
tool_implementations.py

Extracted tool implementation functions (do_* and helpers) from agent_tools.py.
These handle the actual execution logic for each tool type.
"""

import asyncio
import hashlib
import json
import logging
import os
import re
from typing import Any, Dict, List, Optional

MAX_OUTPUT_CHARS = 10_000
MAX_READ_CHARS = 20_000


def get_mcp_manager():
    from src import agent_tools

    return agent_tools.get_mcp_manager()


def _truncate(text: str, limit: int = MAX_OUTPUT_CHARS) -> str:
    if len(text) > limit:
        return text[:limit] + f"\n... (truncated, {len(text)} chars total)"
    return text


logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Read-only external SQL tool
# ---------------------------------------------------------------------------

_SQL_MAX_ROWS_DEFAULT = 100
# Above this many rows, the result set is spilled to a workspace CSV instead of
# being rendered into the model's context (see do_query_sql). Analysis queries
# legitimately return thousands of rows; the model needs them in pandas, not in
# its prompt.
_SQL_SPILL_ROWS = 200
_SQL_PREVIEW_ROWS = 25
# A long but narrow result (a 373-row id/name lookup list) is cheaper inline
# than spilled: spilling it cost a pandas round just to read it back.
_SQL_INLINE_MAX_CHARS = 16_000
# Rows carried to the TABLE WIDGET, which is a different budget from the model's.
# The model gets a 25-row preview because rows in context are expensive and it
# only needs the shape to write the pandas that does the real work. The user gets
# a scrollable, sortable table, where more rows cost nothing but payload — so
# this is deliberately an order of magnitude larger. `trim_rows_to_budget` cuts
# it further if the cells turn out to be wide.
_SQL_WIDGET_ROWS = 500
_SQL_ALLOWED_START = {"select", "with", "show", "describe", "desc", "explain", "pragma"}
_SQL_FORBIDDEN_WORDS = re.compile(
    r"\b(insert|update|delete|merge|replace|upsert|drop|alter|create|truncate|grant|revoke|vacuum|attach|detach|copy|load|call|exec|execute)\b",
    re.IGNORECASE,
)


def _sql_env(*names: str) -> str:
    for name in names:
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    return ""


def _build_sql_url_from_cfg(cfg: dict) -> tuple[Optional[str], Optional[str]]:
    """Build a SQLAlchemy URL from a single saved SQL connection dict.

    Returns (url, error). Credentials stay in process and are never returned.
    """
    from urllib.parse import quote_plus

    db_type = str(cfg.get("db_type") or "mssql").strip().lower()
    host = str(cfg.get("host") or "").strip()
    port = str(cfg.get("port") or "").strip()
    name = str(cfg.get("database") or "").strip()
    user = str(cfg.get("username") or "").strip()
    password = str(cfg.get("password") or "")
    if db_type == "sqlite":
        if not name:
            return None, "Configured SQLite database path is empty."
        return f"sqlite:///{name}", None
    if not host or not name or not user:
        return None, "Saved SQL configuration is incomplete."
    port_part = f":{port}" if port else ""
    if db_type in {"postgres", "postgresql", "pg"}:
        return (
            f"postgresql+psycopg://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    if db_type in {"mysql", "mariadb"}:
        return (
            f"mysql+pymysql://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    if db_type in {"mssql", "sqlserver", "sql_server"}:
        return (
            f"mssql+pymssql://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    return None, f"Unsupported saved SQL database type '{db_type}'."


def _sql_connections() -> list[dict]:
    """Return normalized, enabled SQL connections, each carrying a 'name'.

    Sources, in order: the new ``sql_databases`` list, the legacy single
    ``sql_database`` dict, then the env-var fallback (name ``default``).
    """
    try:
        from src.settings import get_setting

        dbs = get_setting("sql_databases", None)
        legacy = get_setting("sql_database", {})
    except Exception:
        dbs, legacy = None, {}

    conns: list[dict] = []
    if isinstance(dbs, list) and dbs:
        for i, cfg in enumerate(dbs):
            if isinstance(cfg, dict) and cfg.get("enabled"):
                name = str(cfg.get("name") or "").strip() or f"db{i + 1}"
                conns.append({**cfg, "name": name})
    elif isinstance(legacy, dict) and legacy.get("enabled"):
        name = str(legacy.get("name") or "").strip() or "default"
        conns.append({**legacy, "name": name})

    if conns:
        return conns

    url, _ = _build_env_sql_url()
    if url:
        return [{"id": "env", "name": "default", "_url": url}]
    return []


def _resolve_conn_url(conn: dict) -> tuple[Optional[str], Optional[str]]:
    """URL for a connection from ``_sql_connections`` (prebuilt env url or cfg)."""
    if conn.get("_url"):
        return conn["_url"], None
    return _build_sql_url_from_cfg(conn)


# Row-limiting syntax is the one dialect difference that bites on the FIRST
# query: `LIMIT 20` against SQL Server is a hard syntax error, and the model has
# no way to know which engine it is talking to. Stated in the DB-mode note.
_DIALECT_NOTES = {
    "mssql": "SQL Server — row limit is `SELECT TOP n`, not `LIMIT n`.",
    "postgresql": "PostgreSQL — row limit is `LIMIT n`.",
    "mysql": "MySQL — row limit is `LIMIT n`.",
    "mariadb": "MariaDB — row limit is `LIMIT n`.",
    "sqlite": "SQLite — row limit is `LIMIT n`.",
}


def sql_dialect_note(conn: dict) -> str:
    """One-line SQL dialect hint for a connection from ``_sql_connections``."""
    url, err = _resolve_conn_url(conn)
    if err or not url:
        return ""
    return _DIALECT_NOTES.get(url.split(":", 1)[0].split("+", 1)[0].lower(), "")


def _build_external_sql_url() -> tuple[Optional[str], Optional[str]]:
    """Back-compat: URL for the first configured connection (or env fallback).

    Used by the capability/status checks, which only need to know whether *any*
    SQL database is reachable.
    """
    conns = _sql_connections()
    if conns:
        return _resolve_conn_url(conns[0])
    return _build_env_sql_url()


# Database each chat is on: the one its user named (src/sql_target.py) or the one
# last queried by name, so a later call without "database" goes there too. In memory only: after a restart the first configured
# database is the default again, which is also what the system prompt says.
_LAST_SQL_DB: Dict[str, str] = {}
_LAST_SQL_DB_MAX = 2000


def chat_database(session_id: Optional[str]) -> str:
    return _LAST_SQL_DB.get(session_id or "", "")


def set_chat_database(session_id: str, name: str) -> None:
    if len(_LAST_SQL_DB) >= _LAST_SQL_DB_MAX:
        _LAST_SQL_DB.clear()
    _LAST_SQL_DB[session_id] = name


def pick_sql_connection(
    conns: list[dict], requested: str, session_id: Optional[str] = None
) -> tuple[Optional[dict], str, str]:
    """(connection, error, note) for a query_sql/db_memory call.

    Without "database" the call goes to the database this chat used last, else
    to the first configured one, and the note says which. In the model test a
    missing "database" with two configured databases cost 24 failed calls, each
    a whole extra round; naming the choice keeps it visible instead.
    """
    if not conns:
        return None, "No SQL databases are configured.", ""
    if requested:
        conn = next((c for c in conns if c["name"].lower() == requested.lower()), None)
        if conn is None:
            names = ", ".join(c["name"] for c in conns)
            return None, f"Unknown database '{requested}'. Available: {names}.", ""
        if session_id:
            set_chat_database(session_id, conn["name"])
        return conn, "", ""
    if len(conns) == 1:
        return conns[0], "", ""
    last = chat_database(session_id)
    conn = next((c for c in conns if c["name"] == last), None) if last else None
    why = "the one this chat is on" if conn else "the default"
    conn = conn or conns[0]
    others = ", ".join(c["name"] for c in conns if c is not conn)
    return conn, "", f'database "{conn["name"]}" ({why}; also available: {others})'


def _build_env_sql_url() -> tuple[Optional[str], Optional[str]]:
    """Return (url, error) from backend environment variables only."""
    explicit = _sql_env(
        "TALOS_SQL_DATABASE_URL",
        "SQL_DATABASE_URL",
        "READONLY_DATABASE_URL",
        "EXTERNAL_DATABASE_URL",
    )
    if explicit:
        return explicit, None

    db_type = _sql_env("TALOS_SQL_DB_TYPE", "SQL_DB_TYPE", "DB_TYPE", "DATABASE_TYPE").lower()
    sqlite_path = _sql_env("TALOS_SQLITE_PATH", "SQLITE_PATH", "SQL_DATABASE_PATH")
    if db_type == "sqlite" or sqlite_path:
        path = sqlite_path or _sql_env("TALOS_SQL_DB_NAME", "SQL_DB_NAME", "DB_NAME")
        if not path:
            return None, "SQLite is selected but no SQLITE_PATH/SQL_DATABASE_PATH/DB_NAME is set."
        return f"sqlite:///{path}", None

    host = _sql_env("TALOS_SQL_DB_HOST", "SQL_DB_HOST", "DB_HOST", "DATABASE_HOST", "MSSQL_HOST")
    name = _sql_env(
        "TALOS_SQL_DB_NAME", "SQL_DB_NAME", "DB_NAME", "DB_DATABASE", "DATABASE_NAME", "MSSQL_DB"
    )
    user = _sql_env(
        "TALOS_SQL_DB_USER",
        "SQL_DB_USER",
        "DB_USER",
        "DB_USERNAME",
        "DATABASE_USER",
        "MSSQL_READONLY_USER",
    )
    password = _sql_env(
        "TALOS_SQL_DB_PASSWORD",
        "SQL_DB_PASSWORD",
        "DB_PASSWORD",
        "DATABASE_PASSWORD",
        "MSSQL_READONLY_PASSWORD",
    )
    port = _sql_env("TALOS_SQL_DB_PORT", "SQL_DB_PORT", "DB_PORT", "DATABASE_PORT", "MSSQL_PORT")
    if not host or not name or not user:
        return None, (
            "No external SQL database is configured. Set TALOS_SQL_DATABASE_URL or "
            "DB_HOST, DB_NAME, DB_USER, DB_PASSWORD (optionally DB_PORT, DB_TYPE) in the backend environment/.env."
        )

    from urllib.parse import quote_plus

    if not db_type:
        if _sql_env("MSSQL_HOST") or _sql_env("MSSQL_DB"):
            db_type = "mssql"
        elif port == "3306":
            db_type = "mysql"
        elif port == "1433":
            db_type = "mssql"
        else:
            db_type = "postgresql"

    if db_type in {"postgres", "postgresql", "pg"}:
        driver = "postgresql+psycopg"
        port_part = f":{port}" if port else ""
        return (
            f"{driver}://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    if db_type in {"mysql", "mariadb"}:
        driver = "mysql+pymysql"
        port_part = f":{port}" if port else ""
        return (
            f"{driver}://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    if db_type in {"mssql", "sqlserver", "sql_server"}:
        port_part = f":{port}" if port else ""
        return (
            f"mssql+pymssql://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )
    if "+" in db_type:
        port_part = f":{port}" if port else ""
        return (
            f"{db_type}://{quote_plus(user)}:{quote_plus(password)}@{host}{port_part}/{quote_plus(name)}",
            None,
        )

    return (
        None,
        f"Unsupported DB_TYPE '{db_type}'. Use postgresql, mysql, mariadb, mssql, sqlite, or TALOS_SQL_DATABASE_URL.",
    )


def _clean_sql_for_validation(query: str) -> str:
    query = re.sub(r"/\*.*?\*/", " ", query or "", flags=re.DOTALL)
    query = re.sub(r"--[^\n\r]*", " ", query)
    return query.strip()


_TRAILING_LIMIT_RE = re.compile(r"\s+LIMIT\s+(\d+)\s*$", re.I)
_LEADING_SELECT_RE = re.compile(r"^SELECT\s+(DISTINCT\s+)?", re.I)


# T-SQL keywords that models use as a name. "Plan" was the alias, column or CTE
# name of plan/actual comparisons in 22 of 479 queries of the model test, on all
# three models, and each was a lost round ("Incorrect syntax near the keyword 'Plan'").
_MSSQL_RESERVED_NAMES = {"plan"}
# OPTION (USE PLAN …), KEEP PLAN, KEEPFIXED PLAN, ROBUST PLAN: there it is the keyword.
_MSSQL_PLAN_HINT_WORDS = {"use", "keep", "keepfixed", "robust"}
# Comments, strings and quoted names first, so a word inside them is never a match.
_SQL_TOKEN_RE = re.compile(
    r"--[^\r\n]*|/\*.*?\*/|'(?:[^']|'')*'|\"[^\"]*\"|\[(?:[^\]]|\]\])*\]"
    r"|(?<![\w@#$])[@#]{0,2}[^\W\d][\w@#$]*",
    re.DOTALL,
)


def _bracket_reserved_names(query: str) -> tuple:
    """Put reserved words used as names in brackets: `AS Plan` → `AS [Plan]`.

    Returns (query, the words as written). Text in strings, comments and quoted
    names is left as it is."""
    found: List[str] = []
    before = ""

    def swap(match) -> str:
        nonlocal before
        token = match.group(0)
        if token[0] in "'\"[-/":
            return token
        previous, before = before, token.lower()
        if before not in _MSSQL_RESERVED_NAMES or previous in _MSSQL_PLAN_HINT_WORDS:
            return token
        if token not in found:
            found.append(token)
        return f"[{token}]"

    return _SQL_TOKEN_RE.sub(swap, query), found


def _limit_as_top(query: str) -> tuple:
    """A plain `SELECT … LIMIT n` (no TOP yet, no OFFSET) as `SELECT TOP n …`."""
    m = _TRAILING_LIMIT_RE.search(query)
    head = _LEADING_SELECT_RE.match(query)
    if (
        not m
        or not head
        or re.search(r"\bTOP\s*\(?\d", query, re.I)
        or re.search(r"\bOFFSET\b", query, re.I)
    ):
        return query, ""
    body = query[: m.start()]
    rewritten = f"{head.group(0)}TOP {m.group(1)} {body[head.end() :]}"
    return rewritten, f"rewrote LIMIT {m.group(1)} as TOP {m.group(1)}"


def _adapt_sql_dialect(query: str, dialect: str) -> tuple:
    """Rewrite the dialect slips that recur on every SQL Server session.

    Models write `… LIMIT 20` out of habit and name a column `Plan`; SQL Server
    rejects both and the round is lost. A plain trailing LIMIT becomes TOP, and
    a reserved word used as a name is put in brackets. Anything more complex is
    left alone and gets a hint on failure instead. Returns (query, note_or_empty);
    the note goes back with the result, so the model sees what was changed."""
    if dialect != "mssql":
        return query, ""
    query, limit_note = _limit_as_top(query)
    query, names = _bracket_reserved_names(query)
    notes = [limit_note] if limit_note else []
    if names:
        shown = ", ".join(f"[{name}]" for name in names)
        notes.append(f"wrote the reserved word {', '.join(names)} as {shown}")
    return query, ("SQL Server: " + "; ".join(notes)) if notes else ""


# Keywords that start a clause: a syntax error near one of these is about the
# query's structure, not about using a reserved word as a name.
_SQL_CLAUSE_WORDS = {
    "SELECT", "FROM", "WHERE", "GROUP", "ORDER", "BY", "HAVING", "JOIN", "ON", "AND", "OR",
    "UNION", "WITH", "AS", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "CASE",
    "WHEN", "THEN", "ELSE", "END", "IN", "NOT", "IS", "NULL", "OVER", "PARTITION",
}  # fmt: skip


def _sql_tables_in(query: str, dialect: str) -> List[str]:
    """The tables a query reads, as schema.table or table, in order."""
    try:
        import sqlglot
        from sqlglot import exp

        read = {"mssql": "tsql", "postgresql": "postgres"}.get(dialect, dialect or None)
        tree = sqlglot.parse_one(query, read=read)
    except Exception:
        return []
    ctes = {c.alias_or_name.lower() for c in tree.find_all(exp.CTE)}
    out: List[str] = []
    for table in tree.find_all(exp.Table):
        name = table.name
        if not name and isinstance(table.this, exp.Func):
            name = table.this.name  # a table-valued function: FROM dbo.fn(...)
        if not name or name.lower() in ctes:
            continue
        full = f"{table.db}.{name}" if table.db else name
        if full not in out:
            out.append(full)
    return out


def _mssql_object_columns(engine: Any, name: str) -> List[str]:
    try:
        from sqlalchemy import text

        with engine.connect() as c:
            rows = c.execute(
                text(
                    "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID(:n) ORDER BY column_id"
                ),
                {"n": name},
            ).fetchall()
        return [str(r[0]) for r in rows]
    except Exception:
        return []


def _sql_columns_note(engine: Any, query: str, dialect: str, limit: int = 3) -> str:
    """For "invalid column name": the real columns of the tables the query
    reads. The model test showed models guessing names_de/no/c309 one query at
    a time (up to 11 failed queries in one turn); the list ends that."""
    try:
        from sqlalchemy import inspect

        inspector = inspect(engine)
    except Exception:
        return ""
    parts = []
    for full in _sql_tables_in(query, dialect)[:limit]:
        schema, table = full.rsplit(".", 1) if "." in full else (None, full)
        try:
            cols = [c.get("name") for c in inspector.get_columns(table, schema=schema)]
        except Exception:
            cols = []
        if not cols and dialect == "mssql":
            # Table-valued functions (FROM dbo.fn(...)) are not tables to the
            # inspector, but SQL Server lists their result columns all the same.
            cols = _mssql_object_columns(engine, full)
        if cols:
            shown = ", ".join(str(c) for c in cols[:80])
            more = f" (+{len(cols) - 80} more)" if len(cols) > 80 else ""
            parts.append(f"{full}: {shown}{more}")
    return (" Columns that exist — " + "; ".join(parts) + ".") if parts else ""


def _clean_sql_error(message: str) -> str:
    """The driver's message without boilerplate: pymssql repeats "DB-Lib error
    message 20018 … Check messages from the SQL Server" once per statement, and
    SQLAlchemy adds a link. Within the 500 characters shown that pushed out the
    failing SQL itself."""
    # The driver message is a bytes repr, so its line breaks are a literal "\n".
    gap = r"(?:\\n|\s)*"
    message = re.sub(
        gap + r"DB-Lib error message \d+, severity \d+:" + gap + r"General SQL Server error: "
        r"Check messages from the SQL Server" + gap,
        "",
        message,
    )
    message = re.sub(r"\s*\(Background on this error at: [^)]*\)", "", message)
    return re.sub(r"[ \t]{2,}", " ", message).strip()


def _sql_error_hint(message: str, dialect: str) -> str:
    """A concrete next step for errors that otherwise lead to guessing loops."""
    lower = message.lower()
    hints = []
    if "invalid object name" in lower or "no such table" in lower or "does not exist" in lower:
        hints.append(
            "Do not guess table names: use the SQL schema knowledge in your context or "
            'action "list_tables".'
        )
    if "invalid column name" in lower or "no such column" in lower:
        hints.append('Run action "describe" with this table before querying its columns.')
    if dialect == "mssql":
        # An alias like `AS Plan` or a column named Plan hits a T-SQL keyword
        # ("Incorrect syntax near the keyword 'Plan'"): models used it for
        # plan/actual comparisons and stumbled over it repeatedly.
        keyword = re.search(r"near the keyword '([^']+)'", message, re.I)
        if keyword and keyword.group(1).upper() not in _SQL_CLAUSE_WORDS:
            word = keyword.group(1)
            hints.append(
                f"{word} is a reserved word in SQL Server: as an alias or name write it in "
                f"brackets, [{word}], or pick another name."
            )
        if "near 'limit'" in lower:
            hints.append("SQL Server uses SELECT TOP n, not LIMIT.")
        if "is not a recognized built-in function name" in lower:
            hints.append(
                "SQL Server functions: DATENAME(month, d), MONTH(d), YEAR(d), FORMAT(d, 'yyyy-MM'), "
                "CONCAT(), LEN(), ISNULL()."
            )
    return (" Hint: " + " ".join(hints)) if hints else ""


def _validate_readonly_sql(query: str) -> Optional[str]:
    cleaned = _clean_sql_for_validation(query)
    if not cleaned:
        return "Query is empty."
    if ";" in cleaned.rstrip(";"):
        return (
            "Multiple SQL statements are not allowed. Send each SELECT as its own "
            "query_sql call; calls issued in the same message run in parallel. To get "
            "one result, combine them with UNION ALL or a CTE."
        )
    cleaned = cleaned.rstrip(";").strip()
    first = re.match(r"^([a-zA-Z_]+)", cleaned)
    if not first or first.group(1).lower() not in _SQL_ALLOWED_START:
        return (
            "Only read-only SQL statements are allowed (SELECT/WITH/SHOW/DESCRIBE/EXPLAIN/PRAGMA)."
        )
    if _SQL_FORBIDDEN_WORDS.search(cleaned):
        return "Write/admin SQL keywords are not allowed."
    return None


# A table listing below this many names is returned as a plain list.
_TABLE_LIST_COMPACT_MIN = 60
# Names sharing a stem form a group once there are this many of them.
_TABLE_GROUP_MIN = 3
_TRAILING_NUMBER = re.compile(r"^(.*?)(\d+)$")


def _filter_table_names(names: List[str], pattern: str) -> List[str]:
    """Names matching a SQL LIKE pattern (`%`, `_`), case-insensitive.

    Matched against the full `schema.table` name and against the table name
    alone, so `kunden%` finds `dbo.kunden_2024` as well.
    """
    regex = re.compile(
        "^"
        + "".join(".*" if c == "%" else "." if c == "_" else re.escape(c) for c in pattern)
        + "$",
        re.IGNORECASE,
    )
    return [n for n in names if regex.match(n) or regex.match(n.rsplit(".", 1)[-1])]


def _number_ranges(numbers: List[int], width: int) -> str:
    """`[1, 2, 3, 7, 9, 10]` -> `1–3, 7, 9–10`, zero-padded to `width` digits."""
    fmt = (lambda n: str(n).zfill(width)) if width else str
    parts, start, prev = [], numbers[0], numbers[0]
    for n in numbers[1:] + [None]:
        if n is not None and n == prev + 1:
            prev = n
            continue
        parts.append(fmt(start) if start == prev else f"{fmt(start)}–{fmt(prev)}")
        if n is not None:
            start = prev = n
    return ", ".join(parts)


def _compact_table_list(names: List[str]) -> str:
    """Lossless, compact rendering of a table listing for the model.

    Databases often hold whole families of tables that differ only in a
    trailing number (`log_2023`, `t1`…`t500`, one table per year, tenant or
    entity). Listed one per line, a schema with a few thousand of those costs
    tens of thousands of tokens in every later round. Here each family becomes
    one line — `stem<N> (count): 1–124, 130` — from which every original name
    can be rebuilt exactly; zero-padded numbers keep their width. Everything
    else is listed as is. Short listings stay a plain list.
    """
    if len(names) < _TABLE_LIST_COMPACT_MIN:
        return "\n".join(names)
    families: Dict[tuple, List[int]] = {}
    for name in names:
        m = _TRAILING_NUMBER.match(name)
        if m and m.group(1):
            digits = m.group(2)
            # Zero-padded numbers form their own family, so `t01` and `t1`
            # never collapse into the same — ambiguous — range.
            width = len(digits) if len(digits) > 1 and digits.startswith("0") else 0
            families.setdefault((m.group(1), width), []).append(int(digits))
    grouped = {k: sorted(v) for k, v in families.items() if len(v) >= _TABLE_GROUP_MIN}
    in_group = set()
    for (stem, width), nums in grouped.items():
        in_group.update(f"{stem}{str(n).zfill(width) if width else n}" for n in nums)
    singles = [n for n in names if n not in in_group]

    lines = [
        f"{len(names)} tables/views. Families of tables that differ only in a trailing "
        "number are written as stem<N> with the numbers that exist (a–b = every number "
        "from a to b), e.g. `dbo.t<N> (3): 1–2, 5` = dbo.t1, dbo.t2, dbo.t5. Use "
        'action=list_tables with "pattern" (SQL LIKE, e.g. "dbo.t%") to list a subset.'
    ]
    for (stem, width), nums in sorted(grouped.items()):
        lines.append(f"{stem}<N> ({len(nums)}): {_number_ranges(nums, width)}")
    if singles:
        lines.append("Other tables/views:")
        lines.extend(singles)
    return "\n".join(lines)


def _format_sql_rows(rows: List[Dict[str, Any]], max_chars: int = MAX_OUTPUT_CHARS) -> str:
    if not rows:
        return "No rows returned."
    columns = list(rows[0].keys())
    lines = ["| " + " | ".join(columns) + " |", "| " + " | ".join("---" for _ in columns) + " |"]
    for row in rows:
        vals = []
        for col in columns:
            val = row.get(col)
            text = "" if val is None else str(val)
            text = text.replace("|", "\\|").replace("\r", " ").replace("\n", " ")
            vals.append(text[:300])
        lines.append("| " + " | ".join(vals) + " |")
    return _truncate("\n".join(lines), max_chars)


def _sql_json_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    iso = getattr(value, "isoformat", None)
    if callable(iso):
        return iso()
    return str(value)


# Spilled result sets live here rather than at the workspace root. The sandbox
# hides this directory from the artifacts list (SKIP_DIRS in sandboxd.py), so a
# turn that runs ten queries doesn't hand the user ten CSVs they never asked
# for — the deliverable stays the deliverable.
_SQL_SPILL_DIR = ".talos-data"


def _spill_rows_to_csv(columns: List[str], rows: List[Dict[str, Any]]) -> str:
    """Serialize a full result set as CSV text."""
    import csv
    import io

    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=columns, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow({c: r.get(c) for c in columns})
    return buf.getvalue()


def _spill_name(query: str) -> str:
    """A stable filename per query, so re-running one overwrites its spill
    instead of leaving query_1.csv … query_9.csv behind."""
    digest = hashlib.sha1(query.encode("utf-8", "replace")).hexdigest()[:10]
    return f"{_SQL_SPILL_DIR}/query_{digest}.csv"


# Aliases models reach for instead of the real query_sql actions. Echoing the
# tool's own name back as the action is the single most common one.
_SQL_ACTION_ALIASES = {
    "query_sql": "query",
    "sql": "query",
    "select": "query",
    "run_query": "query",
    "execute": "query",
    "list_dbs": "list_databases",
    "databases": "list_databases",
    "list_db": "list_databases",
    "tables": "list_tables",
    "list": "list_tables",
    "show_tables": "list_tables",
    "describe_table": "describe",
    "schema": "describe",
    "search_knowledge": "knowledge",
    "search": "knowledge",
    "notes": "knowledge",
    "docs": "knowledge",
}

_SQL_ACTIONS = {"query", "list_databases", "list_tables", "describe", "knowledge"}


async def _sql_knowledge(args: Dict) -> Dict:
    """Search the mini RAGs of the enabled databases on the model's request."""
    query = str(args.get("query") or "").strip()
    if not query:
        return {"error": 'The "knowledge" action needs "query", in plain words.', "exit_code": 1}
    from src.rag_mini import SECTION_SEPARATOR, retrieve_sections

    database = str(args.get("database") or "").strip()
    if database:
        names = [c["name"] for c in _sql_connections()]
        if database.lower() not in {n.lower() for n in names}:
            return {
                "error": f"Unknown database '{database}'. Available: {', '.join(names)}.",
                "exit_code": 1,
            }
    try:
        # Embedding + vector search are blocking — keep the loop free.
        sections = await asyncio.to_thread(
            retrieve_sections, query, **({"database": database} if database else {})
        )
    except Exception as e:
        logger.warning("SQL knowledge search failed: %s", e)
        return {"error": f"The notes could not be searched: {e}", "exit_code": 1}
    if not sections:
        return {"output": "The notes on this database have nothing on that.", "exit_code": 0}
    return {"output": SECTION_SEPARATOR.join(sections), "exit_code": 0}


def _normalize_sql_action(raw: str, args: Dict) -> str:
    """Map an action alias onto one of the real actions.

    A wrong `action` used to hard-fail a call whose intent was unambiguous
    (`{"query": "SELECT ...", "action": "query_sql"}`), costing the model a
    whole round to rediscover a name the payload already implied.
    """
    action = raw.strip().lower()
    if action in _SQL_ACTIONS:
        return action
    action = _SQL_ACTION_ALIASES.get(action, action)
    if action in _SQL_ACTIONS:
        return action
    # Still unknown: let the payload decide, since the keys say what was meant.
    if str(args.get("query") or "").strip():
        return "query"
    if str(args.get("table") or "").strip():
        return "describe"
    return action


async def do_query_sql(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """Read-only SQL access using backend environment credentials.

    Result sets too large to show inline are written to a CSV in the session
    workspace instead of being dumped into the context: the model gets a
    preview plus a filename it can hand to pandas. Without this a "pull the
    data, build a forecast" turn spends its whole context window on raw rows
    and dies before it produces the deliverable.
    """
    try:
        args = _parse_tool_args(content) if content.strip() else {}
    except ValueError as e:
        return {"error": f"Invalid JSON: {e}", "exit_code": 1}
    if not isinstance(args, dict):
        return {"error": "query_sql expects JSON arguments.", "exit_code": 1}

    action = _normalize_sql_action(str(args.get("action") or "query"), args)
    max_rows = None
    if "max_rows" in args and args.get("max_rows") not in (None, "", 0, "0", "all", "ALL"):
        try:
            max_rows = max(1, int(args.get("max_rows")))
        except (TypeError, ValueError):
            max_rows = _SQL_MAX_ROWS_DEFAULT

    if action == "list_databases":
        conns = _sql_connections()
        if not conns:
            return {"error": "No SQL databases are configured.", "exit_code": 1}
        lines = []
        for c in conns:
            dt = str(c.get("db_type") or ("url" if c.get("_url") else "")).strip()
            host = str(c.get("host") or "").strip()
            detail = "/".join(p for p in (dt, host) if p)
            lines.append(f"{c['name']}" + (f" ({detail})" if detail else ""))
        return {"output": "Available databases:\n" + "\n".join(lines), "exit_code": 0}

    if action == "knowledge":
        return await _sql_knowledge(args)

    conns = _sql_connections()
    if not conns:
        _, err = _build_external_sql_url()
        return {"error": err or "No SQL database is configured.", "exit_code": 1}

    requested = str(args.get("database") or "").strip()
    conn, err, db_note = pick_sql_connection(conns, requested, session_id)
    if conn is None:
        return {"error": err, "exit_code": 1}

    url, err = _resolve_conn_url(conn)
    if err or not url:
        return {"error": err or "No SQL database URL could be built.", "exit_code": 1}

    def _run() -> Dict:
        try:
            from sqlalchemy import create_engine, inspect, text
            from sqlalchemy.exc import SQLAlchemyError
        except Exception as exc:
            return {"error": f"SQLAlchemy is required for query_sql ({exc}).", "exit_code": 1}

        engine = None
        try:
            engine = create_engine(url, pool_pre_ping=True, connect_args={})
            if action == "list_tables":
                inspector = inspect(engine)
                names = []
                for schema in inspector.get_schema_names():
                    if schema.lower() in {"information_schema", "pg_catalog", "sys"}:
                        continue
                    try:
                        for table in inspector.get_table_names(schema=schema):
                            names.append(f"{schema}.{table}" if schema else table)
                        for view in inspector.get_view_names(schema=schema):
                            names.append(f"{schema}.{view}" if schema else view)
                    except Exception:
                        continue
                names = sorted(dict.fromkeys(names))
                pattern = str(args.get("pattern") or "").strip()
                if pattern:
                    names = _filter_table_names(names, pattern)
                if max_rows is not None:
                    names = names[:max_rows]
                # A schema listing is a two-column table, and on a real database
                # it is the LONGEST thing this tool ever returns — a BI schema
                # runs to thousands of names. Splitting schema from table also
                # makes the widget sortable by schema, which a newline-joined
                # blob cannot be.
                listed = [
                    dict(zip(("schema", "table"), n.split(".", 1) if "." in n else ("", n)))
                    for n in names
                ]
                if not names:
                    output = "No tables found" + (f" matching {pattern!r}." if pattern else ".")
                else:
                    output = _compact_table_list(names)
                return {
                    "output": output,
                    "_columns": ["schema", "table"],
                    "_widget_rows": listed[:_SQL_WIDGET_ROWS],
                    "_widget_label": f"{len(names)} tables",
                    "_widget_total": len(names),
                    "exit_code": 0,
                }

            if action == "describe":
                table = str(args.get("table") or "").strip()
                if not table or not re.match(r"^[A-Za-z0-9_.]+$", table):
                    return {
                        "error": "describe requires a safe table name like schema.table.",
                        "exit_code": 1,
                    }
                schema, table_name = table.rsplit(".", 1) if "." in table else (None, table)
                inspector = inspect(engine)
                cols = inspector.get_columns(table_name, schema=schema)
                rows = [
                    {
                        "name": c.get("name"),
                        "type": str(c.get("type")),
                        "nullable": c.get("nullable"),
                    }
                    for c in cols
                ]
                return {
                    "output": _format_sql_rows(rows),
                    "rows": rows,
                    "_columns": ["name", "type", "nullable"],
                    "_widget_rows": rows,
                    "_widget_label": table,
                    "exit_code": 0,
                }

            if action != "query":
                return {
                    "error": (
                        f'Unknown action {action!r}. Use one of: "query" (with a "query" '
                        'field), "list_databases", "list_tables", "describe" (with a '
                        '"table" field), "knowledge" (with a "query" field in plain words). '
                        'Omit "action" entirely to run a query.'
                    ),
                    "exit_code": 1,
                }

            query = str(args.get("query") or "").strip()
            validation_error = _validate_readonly_sql(query)
            if validation_error:
                return {"error": validation_error, "exit_code": 1}
            query = _clean_sql_for_validation(query).rstrip(";").strip()
            query, rewrite_note = _adapt_sql_dialect(query, getattr(engine.dialect, "name", ""))
            with engine.connect() as conn:
                result = conn.execute(text(query))
                columns = list(result.keys())
                rows = []
                row_count = 0
                for row in result:
                    row_count += 1
                    if max_rows is None or len(rows) < max_rows:
                        rows.append({col: _sql_json_value(val) for col, val in zip(columns, row)})
                truncated = max_rows is not None and row_count > max_rows
                out: Dict[str, Any] = {
                    "row_count": row_count,
                    "truncated": truncated,
                    "exit_code": 0,
                    # Underscore keys are stripped before the result leaves this
                    # function; they exist only to hand the widget builder the
                    # columns (which an empty result set cannot supply from its
                    # rows) and the wider row set the user's table gets.
                    "_columns": columns,
                    "_widget_rows": rows[:_SQL_WIDGET_ROWS],
                    "_widget_label": query,
                }
                # Big result sets go to a CSV rather than into the context. The
                # model still sees the columns and a head preview, which is all
                # it needs to write the pandas code that does the real work.
                rendered = _format_sql_rows(rows) if len(rows) <= 2000 else None
                if len(rows) > _SQL_SPILL_ROWS and (
                    rendered is None or len(rendered) > _SQL_INLINE_MAX_CHARS
                ):
                    out["_spill_csv"] = _spill_rows_to_csv(columns, rows)
                    out["_spill_name"] = _spill_name(query)
                    out["_spill_rows"] = len(rows)
                    preview = _format_sql_rows(rows[:_SQL_PREVIEW_ROWS])
                    out["output"] = (
                        f"{len(rows)} rows x {len(columns)} columns. "
                        f"First {min(_SQL_PREVIEW_ROWS, len(rows))} shown:\n\n{preview}"
                    )
                    out["rows"] = rows[:_SQL_PREVIEW_ROWS]
                else:
                    out["output"] = rendered
                    out["rows"] = rows
                if truncated:
                    out["output"] += f"\n\nReturned first {max_rows} of {row_count} rows."
                if rewrite_note:
                    out["output"] = f"({rewrite_note})\n{out['output']}"
                return out
        except SQLAlchemyError as exc:
            message = _clean_sql_error(str(exc))
            dialect = getattr(getattr(engine, "dialect", None), "name", "")
            hint = _sql_error_hint(message, dialect)
            if (
                engine is not None
                and action == "query"
                and (
                    "invalid column name" in message.lower() or "no such column" in message.lower()
                )
            ):
                hint += _sql_columns_note(engine, str(args.get("query") or ""), dialect)
            return {
                "error": f"SQL query failed: {exc.__class__.__name__}: {message[:500]}" + hint,
                "exit_code": 1,
            }
        except Exception as exc:
            return {
                "error": f"SQL tool failed: {exc.__class__.__name__}: {str(exc)[:500]}",
                "exit_code": 1,
            }

    result = await asyncio.to_thread(_run)
    if db_note:
        if result.get("error"):
            result["error"] = f"{result['error']} (Ran on {db_note}.)"
        elif isinstance(result.get("output"), str):
            result["output"] = f"(Ran on {db_note}.)\n{result['output']}"

    widget_columns = result.pop("_columns", None)
    widget_rows = result.pop("_widget_rows", None)
    widget_label = result.pop("_widget_label", "")
    widget_total = result.pop("_widget_total", None)

    csv_text = result.pop("_spill_csv", None)
    name = result.pop("_spill_name", "")
    n_spilled = result.pop("_spill_rows", 0)
    if csv_text:
        try:
            from src.sandbox_client import file_tool_in_sandbox

            written = await file_tool_in_sandbox(
                owner=owner,
                session_id=session_id,
                operation="write",
                payload={"path": name, "content": csv_text},
            )
            if written.get("exit_code") not in (0, None):
                raise RuntimeError(written.get("error") or "write failed")
            result["spill_path"] = name
            result["output"] += (
                f"\n\nAll {n_spilled} rows were written to `{name}` — the full result "
                f"set is NOT in this message. Read it with `pd.read_csv('{name}')`; do "
                f"not re-query to page through the rows. This is working data, not a "
                f"deliverable: it stays out of the user's file list, so write anything "
                f"they should actually receive to `output/`."
            )
        except Exception as e:
            # No workspace (no session_id, sandbox off, write failed) — say so
            # rather than implying a file exists.
            logger.warning(f"query_sql spill write failed: {e}")
            result["output"] += (
                f"\n\nOnly the preview above is shown ({n_spilled} rows matched) and the "
                "full set could not be saved to your workspace. Narrow the query with "
                "WHERE/GROUP BY, or aggregate in SQL instead of pulling raw rows."
            )

    if widget_columns is not None and widget_rows is not None:
        result["widget"] = _build_table_widget(
            columns=widget_columns,
            rows=widget_rows,
            row_count=(
                widget_total
                if widget_total is not None
                else result.get("row_count", len(widget_rows))
            ),
            label=widget_label,
            database=conn["name"] if len(conns) > 1 else "",
            spill_path=result.get("spill_path", ""),
        )
    return result


def _build_table_widget(
    columns: List[str],
    rows: List[Dict[str, Any]],
    row_count: int,
    label: str,
    database: str = "",
    spill_path: str = "",
) -> Dict[str, Any]:
    """The user's copy of a result set: a sortable table.

    Rows travel as ARRAYS, not as the dicts the model's formatter uses. A result
    set repeats its column names once per row in dict form, which on a 20-column
    query is most of the payload and buys nothing — the header carries the names
    already.
    """
    from src.widgets import make_widget, trim_rows_to_budget

    names = [str(c) for c in columns]
    matrix = [[row.get(name) for name in names] for row in rows]
    fitted, dropped = trim_rows_to_budget(matrix)

    return make_widget(
        "table",
        {
            "columns": names,
            "rows": fitted,
            # Three different numbers, and the table shows all three when they
            # disagree: how many the query matched, how many are in this payload,
            # and whether the rest went to a file the user can open.
            "rowCount": int(row_count or 0),
            "shown": len(fitted),
            "trimmed": dropped > 0,
            "label": str(label or "")[:300],
            "database": database,
            "spillPath": spill_path or "",
        },
    )


# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------


def _parse_tool_args(content):
    """Parse a tool-call argument blob.

    Accepts either a JSON string or an already-decoded dict. Unwraps the
    common `{"body": {...}}` envelope that smaller models emit when they
    read tool descriptions like "Body is JSON: {...}" literally — they
    pass `body` as a field name rather than treating it as a noun.

    Returns a dict on success, raises ValueError on bad JSON.
    """
    if isinstance(content, str):
        try:
            args = json.loads(content) if content.strip() else {}
        except (json.JSONDecodeError, TypeError) as e:
            raise ValueError(str(e))
    elif isinstance(content, dict):
        args = content
    else:
        args = {}
    # Unwrap {"body": {...}} envelope — but only if `body` is the sole key
    # and points at a dict. We don't want to clobber a legitimate `body`
    # field on tools where it's a real arg (e.g. send_email body text).
    if (
        isinstance(args, dict)
        and len(args) == 1
        and "body" in args
        and isinstance(args["body"], dict)
        and "action"
        in args["body"]  # extra safety: only unwrap if the inner dict looks like a tool call
    ):
        args = args["body"]
    return args


# ---------------------------------------------------------------------------
# Active document state
# ---------------------------------------------------------------------------

_active_document_id: Optional[str] = None
_active_model: Optional[str] = None


def set_active_document(doc_id: Optional[str]):
    """Set the active document ID for document tool execution."""
    global _active_document_id
    _active_document_id = doc_id


def set_active_model(model: Optional[str]):
    """Set the current model name for version summaries."""
    global _active_model
    _active_model = model


def get_active_document():
    return _active_document_id


def clear_active_document(doc_id: Optional[str] = None) -> bool:
    """Clear the in-memory active-document pointer.

    With ``doc_id`` given, only clears when it matches the current pointer, so a
    different active document is left untouched. Returns True if it was cleared.

    Called when a document is detached from its session or deleted (its tab is
    closed): without this, the stale pointer makes the last-resort doc-injection
    path re-surface a closed document in a later, unrelated chat — even one whose
    session no longer matches — because an unlinked doc has session_id NULL (#1160).
    """
    global _active_document_id
    if doc_id is None or _active_document_id == doc_id:
        _active_document_id = None
        return True
    return False


def _owned_document_query(query, Document, owner: Optional[str]):
    if owner is None:
        # A bare Python `False` is not a valid SQL expression — SQLAlchemy 1.4
        # deprecates it and 2.0 raises ArgumentError. Use the SQL `false()`
        # literal to return zero rows for an unscoped (owner-less) query.
        from sqlalchemy import false

        return query.filter(false())
    return query.filter(Document.owner == owner)


def _get_owned_document(db, Document, doc_id: str, owner: Optional[str], active_only: bool = False):
    q = db.query(Document).filter(Document.id == doc_id)
    if active_only:
        q = q.filter(Document.is_active == True)
    q = _owned_document_query(q, Document, owner)
    return q.first()


def _most_recent_owned_document(db, Document, owner: Optional[str], active_only: bool = False):
    q = db.query(Document)
    if active_only:
        q = q.filter(Document.is_active == True)
    q = _owned_document_query(q, Document, owner)
    return q.order_by(Document.updated_at.desc()).first()


# ---------------------------------------------------------------------------
# Document tools — create/update/edit/suggest living documents
# ---------------------------------------------------------------------------


def _sniff_doc_language(text: str) -> str:
    """Best-effort detect a document's language from its content when the model
    didn't specify one. Defaults to 'markdown' (prose). Recognizes the common
    markup/code types the editor supports so e.g. an SVG isn't saved as markdown."""
    import json as _json
    import re as _re2

    s = (text or "").strip()
    if not s:
        return "markdown"
    head = s[:600]
    hl = head.lower()
    if _looks_like_email_document(s):
        return "email"
    # Markup (unambiguous)
    if "<svg" in hl:
        return "svg"
    if hl.startswith("<?xml"):
        return "xml"
    if (
        hl.startswith("<!doctype html")
        or hl.startswith("<html")
        or _re2.search(r"<(div|body|head|p|span|table|button|h[1-6]|ul|ol|li|img)\b", hl)
    ):
        return "html"
    # JSON
    if s[0] in "{[":
        try:
            _json.loads(s)
            return "json"
        except Exception:
            pass
    # Shebang
    first = s.split("\n", 1)[0].strip().lower()
    if first.startswith("#!"):
        return "python" if "python" in first else "bash"
    # Code by strong leading signals (line-anchored so prose with stray words won't match)
    if _re2.search(r"(?m)^\s*(def \w|class \w|import \w|from \w[\w.]* import )", s):
        return "python"
    if _re2.search(r"(?m)^\s*(function \w|const \w|let \w|export |import .* from )", s):
        return "javascript"
    if _re2.search(r"(?mi)^\s*(select .* from |create table |insert into |update \w)", s):
        return "sql"
    if _re2.search(r"(?m)^[.#]?[\w-]+\s*\{[^{}]*:[^{}]*;", s):
        return "css"
    return "markdown"


def _looks_like_email_document(text: str = "", title: str = "") -> bool:
    import re as _re

    title_l = (title or "").strip().lower()
    if title_l in {"new email", "new mail", "new message"}:
        return True
    s = (text or "").lstrip()
    if "\n---\n" in s and _re.search(r"(?im)^To:\s*", s) and _re.search(r"(?im)^Subject:\s*", s):
        return True
    return bool(_re.search(r"(?im)^To:\s*", s) and _re.search(r"(?im)^Subject:\s*", s))


def _coerce_email_document_content(existing: str, incoming: str) -> str:
    """Keep email docs in the To/Subject/---/body shape even if a model writes
    only the body or dumps header labels without the separator."""
    import re as _re

    old = existing or ""
    new = (incoming or "").strip()
    if "\n---\n" in new:
        return new
    header = old.split("\n---\n", 1)[0] if "\n---\n" in old else "To: \nSubject: "
    if _looks_like_email_document(new):
        lines = new.splitlines()
        last_header_idx = -1
        header_re = _re.compile(
            r"^(To|Cc|Bcc|Subject|In-Reply-To|References|X-Source-UID|X-Source-Folder|X-Attachments):",
            _re.I,
        )
        for i, line in enumerate(lines):
            if header_re.match(line.strip()):
                last_header_idx = i
        body_lines = lines[last_header_idx + 1 :] if last_header_idx >= 0 else lines
        while body_lines and not body_lines[0].strip():
            body_lines.pop(0)
        body = "\n".join(body_lines).strip()
    else:
        body = new
    return header.rstrip() + "\n---\n" + body


async def do_create_document(
    content_block: str, session_id: Optional[str] = None, owner: Optional[str] = None
) -> Dict:
    """Create a new document. Supports two formats:
      1) Line-based: line 1 = title, line 2 (optional) = language, rest = content
      2) XML-like tags: <title>...</title><language>...</language><content>...</content>
    Some models mix them — strip any XML-style tags and fall back to line parsing."""
    import re as _re
    import uuid

    from src.database import Document, DocumentVersion, SessionLocal
    from src.database import Session as DbSession

    raw = content_block or ""

    # Known languages the editor understands (match the <select> in HTML)
    _KNOWN_LANGS = {
        "python",
        "javascript",
        "typescript",
        "html",
        "css",
        "markdown",
        "json",
        "yaml",
        "bash",
        "sql",
        "rust",
        "go",
        "java",
        "c",
        "cpp",
        "xml",
        "toml",
        "ini",
        "ruby",
        "php",
        "csv",
        "email",
        "text",
        "plain",
        "svg",
    }

    # Try XML tag extraction first
    title = None
    language = None
    content = None
    mt = _re.search(r"<title>\s*(.*?)\s*</title>", raw, _re.DOTALL | _re.IGNORECASE)
    ml = _re.search(r"<language>\s*(.*?)\s*</language>", raw, _re.DOTALL | _re.IGNORECASE)
    mc = _re.search(r"<content>\s*(.*?)\s*</content>", raw, _re.DOTALL | _re.IGNORECASE)
    if mt or mc:
        title = mt.group(1).strip() if mt else None
        language = ml.group(1).strip().lower() if ml else None
        content = mc.group(1) if mc else None

    # Fall back to line-based parsing. First strip any stray XML-ish tags.
    if title is None or content is None:
        cleaned = _re.sub(r"</?(?:title|language|content)>", "", raw)
        lines = cleaned.strip().split("\n")
        if title is None:
            title = lines[0].strip() if lines else "Untitled"
            lines = lines[1:]
        # Only consume second line as language if it looks like a valid short lang token
        if language is None and lines:
            candidate = lines[0].strip().lower()
            if (
                candidate
                and len(candidate) < 20
                and " " not in candidate
                and candidate in _KNOWN_LANGS
            ):
                language = candidate
                lines = lines[1:]
        if content is None:
            content = "\n".join(lines)

    # Validate language: must be in known set, else default based on content
    if language and language not in _KNOWN_LANGS:
        language = None
    if not language:
        # No explicit language — sniff it from the content so an SVG / HTML / JSON
        # / code document isn't silently saved as markdown. Prose → markdown.
        language = _sniff_doc_language(content)
    if _looks_like_email_document(content, title):
        language = "email"

    if not title:
        title = "Untitled"
    if _re.match(r"^(?:untitled|document(?::|$)|code\s*\()", title, _re.IGNORECASE):
        from routes.document_helpers import _derive_title

        derived = _derive_title(content)
        if derived != "Untitled":
            title = derived

    if not session_id:
        return {"error": "No session context for document creation"}

    db = SessionLocal()
    try:
        doc_id = str(uuid.uuid4())
        ver_id = str(uuid.uuid4())

        # Inherit ownership from the chat session so the doc survives that
        # session later being deleted (session_id → NULL).
        _sess = db.query(DbSession).filter(DbSession.id == session_id).first()
        if owner is not None and (not _sess or _sess.owner != owner):
            return {"error": "Cannot create document in another user's session"}
        _owner = _sess.owner if _sess else None

        doc = Document(
            id=doc_id,
            session_id=session_id,
            title=title,
            language=language,
            current_content=content,
            version_count=1,
            is_active=True,
            owner=_owner,
        )
        ver = DocumentVersion(
            id=ver_id,
            document_id=doc_id,
            version_number=1,
            content=content,
            summary=f"Created by {_active_model or 'AI'}",
            source="ai",
        )
        db.add(doc)
        db.add(ver)
        db.commit()

        set_active_document(doc_id)

        return {
            "action": "create",
            "doc_id": doc_id,
            "title": title,
            "language": language,
            "content": content,
            "version": 1,
        }
    except Exception as e:
        db.rollback()
        return {"error": f"Failed to create document: {e}"}
    finally:
        db.close()


async def do_update_document(
    content: str, doc_id: Optional[str] = None, owner: Optional[str] = None
) -> Dict:
    """Update an existing document. Content = full new document text."""
    import uuid

    from src.database import Document, DocumentVersion, SessionLocal

    target_id = doc_id or _active_document_id

    db = SessionLocal()
    try:
        doc = None
        if target_id:
            doc = _get_owned_document(db, Document, target_id, owner)
        if not doc:
            doc = _most_recent_owned_document(db, Document, owner)
            if doc:
                target_id = doc.id
                set_active_document(target_id)
                logger.info(f"update_document: fell back to most recent doc id={target_id}")
        if not doc:
            return {"error": "No documents exist to update"}

        is_email_doc = doc.language == "email" or _looks_like_email_document(
            doc.current_content or "", doc.title or ""
        )
        new_content = (
            _coerce_email_document_content(doc.current_content or "", content)
            if is_email_doc
            else content.strip()
        )
        if is_email_doc:
            doc.language = "email"

        new_ver = doc.version_count + 1
        ver = DocumentVersion(
            id=str(uuid.uuid4()),
            document_id=target_id,
            version_number=new_ver,
            content=new_content,
            summary=f"Updated by {_active_model or 'AI'}",
            source="ai",
        )
        doc.current_content = new_content
        doc.version_count = new_ver
        db.add(ver)
        db.commit()

        return {
            "action": "update",
            "doc_id": target_id,
            "title": doc.title,
            "language": doc.language,
            "content": new_content,
            "version": new_ver,
        }
    except Exception as e:
        db.rollback()
        return {"error": f"Failed to update document: {e}"}
    finally:
        db.close()


def parse_edit_blocks(content: str) -> list:
    """Parse <<<FIND>>>...<<<REPLACE>>>...<<<END>>> blocks."""
    edits = []
    pattern = r"<<<FIND>>>\n(.*?)\n<<<REPLACE>>>\n(.*?)\n<<<END>>>"
    for m in re.finditer(pattern, content, re.DOTALL):
        edits.append({"find": m.group(1), "replace": m.group(2)})
    return edits


async def do_edit_document(
    content: str, doc_id: Optional[str] = None, owner: Optional[str] = None
) -> Dict:
    """Apply targeted FIND/REPLACE edits to an existing document."""
    import uuid

    from src.database import Document, DocumentVersion, SessionLocal

    target_id = doc_id or _active_document_id

    edits = parse_edit_blocks(content)
    if not edits:
        return {"error": "No valid <<<FIND>>>...<<<REPLACE>>>...<<<END>>> blocks found"}

    db = SessionLocal()
    try:
        doc = None
        if target_id:
            doc = _get_owned_document(db, Document, target_id, owner)
        if not doc:
            # Fallback: most recently updated document. Avoids "no active doc" errors
            # after server restart or when the agent loses track of which doc to edit.
            doc = _most_recent_owned_document(db, Document, owner)
            if doc:
                target_id = doc.id
                set_active_document(target_id)
                logger.info(
                    f"edit_document: fell back to most recent doc id={target_id} title={doc.title!r}"
                )
        if not doc:
            return {"error": "No documents exist to edit"}

        updated_content = doc.current_content
        applied = 0
        skipped = 0
        for edit in edits:
            _find = edit["find"]
            if _find in updated_content:
                updated_content = updated_content.replace(_find, edit["replace"], 1)
                applied += 1
            else:
                # Defensive: the active-doc context shows a "N\t" line-number
                # gutter for reference. Weaker models sometimes copy that prefix
                # into FIND. If the exact match failed, retry with a leading
                # "<digits><tab>" stripped from each FIND line — but only use it
                # when that stripped form actually matches, so we never corrupt a
                # legitimately tab-prefixed document.
                _stripped = "\n".join(re.sub(r"^\d+\t", "", _l) for _l in _find.split("\n"))
                if _stripped != _find and _stripped in updated_content:
                    updated_content = updated_content.replace(_stripped, edit["replace"], 1)
                    applied += 1
                    logger.info(
                        "edit_document: matched after stripping line-number gutter from FIND"
                    )
                else:
                    logger.warning(f"edit_document: FIND text not found, skipping: {_find[:80]!r}")
                    skipped += 1

        if applied == 0:
            return {
                "error": f"No edits applied — none of the FIND blocks matched the document content (skipped {skipped})"
            }

        new_ver = doc.version_count + 1
        ver = DocumentVersion(
            id=str(uuid.uuid4()),
            document_id=target_id,
            version_number=new_ver,
            content=updated_content,
            summary=f"Edited by {_active_model or 'AI'} ({applied} edit(s))",
            source="ai",
        )
        doc.current_content = updated_content
        doc.version_count = new_ver
        db.add(ver)
        db.commit()

        return {
            "action": "edit",
            "doc_id": target_id,
            "title": doc.title,
            "language": doc.language,
            "content": updated_content,
            "version": new_ver,
            "applied": applied,
            "skipped": skipped,
        }
    except Exception as e:
        db.rollback()
        return {"error": f"Failed to edit document: {e}"}
    finally:
        db.close()


def parse_suggest_blocks(content: str) -> list:
    """Parse <<<FIND>>>...<<<SUGGEST>>>...<<<REASON>>>...<<<END>>> blocks."""
    suggestions = []
    _skip_phrases = ["no change", "clear", "fine as", "looks good", "no improvement", "keep as"]
    pattern = r"<<<FIND>>>\n(.*?)\n<<<SUGGEST>>>\n(.*?)\n<<<REASON>>>\n(.*?)\n<<<END>>>"
    for m in re.finditer(pattern, content, re.DOTALL):
        find_text = m.group(1)
        replace_text = m.group(2)
        reason = m.group(3).strip()
        # Skip no-op suggestions where find == replace or reason says no change
        if find_text.strip() == replace_text.strip():
            continue
        if any(phrase in reason.lower() for phrase in _skip_phrases):
            continue
        suggestions.append(
            {
                "id": f"sugg-{len(suggestions) + 1}",
                "find": find_text,
                "replace": replace_text,
                "reason": reason,
            }
        )
    return suggestions


async def do_suggest_document(
    content: str, doc_id: str = None, owner: Optional[str] = None
) -> Dict:
    """Create inline suggestions for the active document WITHOUT modifying it."""
    from src.database import Document, SessionLocal

    target_id = doc_id or _active_document_id
    if not target_id:
        return {"error": "No active document to suggest on"}

    suggestions = parse_suggest_blocks(content)
    if not suggestions:
        return {
            "error": "No valid <<<FIND>>>...<<<SUGGEST>>>...<<<REASON>>>...<<<END>>> blocks found"
        }

    db = SessionLocal()
    try:
        doc = _get_owned_document(db, Document, target_id, owner)
        if not doc:
            return {"error": f"Document {target_id} not found"}

        # Validate that FIND text exists in document
        valid = []
        for s in suggestions:
            if s["find"] in doc.current_content:
                valid.append(s)
            else:
                logger.warning(
                    f"suggest_document: FIND text not found, skipping: {s['find'][:80]!r}"
                )

        if not valid:
            return {"error": "No suggestions matched the document content"}

        return {
            "action": "suggest",
            "doc_id": target_id,
            "suggestions": valid,
            "count": len(valid),
        }
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Search chats
# ---------------------------------------------------------------------------


async def do_background_task(content: str, session_id: Optional[str] = None) -> Dict:
    """`background_task` — run a whole task detached and report back later.

    The agent's escape hatch for work that would otherwise hold the chat
    stream open for minutes: a research sweep, a big refactor, a slow query
    plus write-up. The task runs as its own nested agent turn with its own
    tool budget; when it finishes, src/bg_monitor.py auto-continues THIS
    conversation with the report, so the user hears back without asking.

    Returns immediately — the point is that the current turn keeps going.
    """
    try:
        args = _parse_tool_args(content)
    except ValueError as e:
        return {"error": f"Invalid JSON arguments: {e}", "exit_code": 1}
    task = str((args or {}).get("task") or "").strip()
    if not task:
        return {"error": "background_task requires a non-empty 'task'.", "exit_code": 1}
    if not session_id:
        return {
            "error": "background_task needs a chat to report back into; none is available here.",
            "exit_code": 1,
        }
    label = str((args or {}).get("label") or "").strip()
    try:
        from src import bg_agent_task

        rec = bg_agent_task.start(task, session_id, label=label)
    except Exception as e:
        logger.error(f"background_task launch failed: {e}")
        return {"error": f"Could not start the background task: {e}", "exit_code": 1}

    return {
        "output": (
            f"Background task {rec['id']} started: {rec['command']}\n"
            "It runs on its own and its report will be delivered into this chat when it finishes. "
            "Do NOT wait for it and do not poll for it — continue with (or finish) what you were "
            "doing, and tell the user it is running in the background."
        ),
        "exit_code": 0,
    }


async def do_search_chats(query: str, limit: int = 20, owner: str | None = None) -> Dict:
    """Search past chat messages for the calling user's sessions only.

    Without an owner filter this used to leak EVERY user's chat history
    into the agent's `search_chats` results (v2 review HIGH-11). The
    caller in `tool_execution.execute_tool_block` now plumbs the owner
    through; legacy callers without owner pass through as before but
    will only see legacy/null-owner rows.
    """
    from src.database import ChatMessage as DBChatMessage
    from src.database import Session as DBSession
    from src.database import SessionLocal

    # Escape LIKE wildcards in the user-supplied query so a stray % or _
    # doesn't widen the match (and to keep the response deterministic).
    safe_q = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    db = SessionLocal()
    try:
        q = (
            db.query(DBChatMessage, DBSession.id, DBSession.name)
            .join(DBSession, DBChatMessage.session_id == DBSession.id)
            .filter(
                DBSession.archived == False,
                DBChatMessage.content.ilike(f"%{safe_q}%", escape="\\"),
                DBChatMessage.role.in_(["user", "assistant"]),
            )
        )
        if owner is not None:
            # Restrict to this user's sessions plus legacy null-owner
            # rows (so single-user upgrades keep seeing their own data).
            q = q.filter((DBSession.owner == owner) | (DBSession.owner.is_(None)))
        rows = q.order_by(DBChatMessage.timestamp.desc()).limit(limit).all()

        if not rows:
            return {"results": f'No chats found matching "{query}".'}

        # Group by session to avoid duplicate links
        seen_sessions = {}
        for msg, session_id, session_name in rows:
            if session_id not in seen_sessions:
                content = msg.content or ""
                lower_content = content.lower()
                idx = lower_content.find(query.lower())
                if idx == -1:
                    snippet = content[:150]
                else:
                    start = max(0, idx - 60)
                    end = min(len(content), idx + len(query) + 60)
                    snippet = (
                        ("..." if start > 0 else "")
                        + content[start:end]
                        + ("..." if end < len(content) else "")
                    )
                seen_sessions[session_id] = {
                    "name": session_name or "Untitled",
                    "snippet": snippet,
                    "role": msg.role,
                    "timestamp": msg.timestamp.isoformat() if msg.timestamp else None,
                }

        lines = [f'Found {len(seen_sessions)} session(s) matching "{query}":\n']
        for sid, info in seen_sessions.items():
            lines.append(f"- **{info['name']}** (#{sid})")
            lines.append(f"  Link: [Open chat](#{sid})")
            lines.append(f"  > {info['snippet']}")
            lines.append("")

        return {"results": "\n".join(lines)}
    except Exception as e:
        logger.error(f"search_chats failed: {e}")
        return {"error": str(e), "exit_code": 1}
    finally:
        db.close()


async def do_search_knowledge(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """`search_knowledge` — let the agent query the knowledge base itself.

    The counterpart to auto-injection (``rag_pipeline.auto_inject_enabled``).
    Instead of prefixing retrieved chunks onto every user turn — which is how a
    contentless follow-up like "alle drei" ended up resolved against an
    unrelated PDF — the model asks when it actually wants to look something up.

    Both paths go through ``ChatProcessor.retrieve()``, so the relevance gates
    (rerank floor, lexical evidence, companion figures, pixel gate) live in
    exactly one place. ``ChatProcessor(None)`` is fine here: ``retrieve()``
    searches the registry's chat-enabled bases, just as the injection path does.

    Returns the retrieved sections under ``output`` plus the citation dicts
    under ``rag_sources`` so the caller can merge them into the turn's sources
    and run the existing post-generation figure/citation guards.
    """
    try:
        args = _parse_tool_args(content)
    except ValueError as e:
        return {"error": f"Invalid JSON arguments: {e}", "exit_code": 1}
    query = str((args or {}).get("query") or "").strip()
    if not query:
        return {"error": "search_knowledge requires a non-empty 'query'.", "exit_code": 1}
    document = str((args or {}).get("document") or "").strip()
    try:
        top_k = int((args or {}).get("k") or 0) or None
    except (TypeError, ValueError):
        top_k = None

    try:
        from src.chat_processor import ChatProcessor

        # retrieve() is fully synchronous (httpx.Client embed call + a Chroma
        # query + rerank). Calling it directly pins the event loop for its
        # whole duration, which stalls every other in-flight tool and the SSE
        # stream itself — so it must run off-loop now that a round can have
        # several tools in flight at once.
        if document:
            sources, block, miss = await asyncio.to_thread(
                _search_one_document, query, document, top_k, session_id, owner
            )
        else:
            processor = ChatProcessor(None)
            extra = {"top_k": top_k} if top_k else {}
            sources, block = await asyncio.to_thread(
                processor.retrieve, query, citation_session=session_id, user=owner, **extra
            )
            miss = getattr(processor, "last_miss", {}) or {}
    except Exception as e:
        from src.rag_navigate import NavigationError

        if isinstance(e, NavigationError):
            return {"error": str(e), "exit_code": 1}
        logger.error(f"search_knowledge failed: {e}")
        return {"error": str(e), "exit_code": 1}

    if not sources:
        try:
            from src.rag_navigate import literal_mentions

            terms, mentions = await asyncio.to_thread(literal_mentions, query, document, owner)
        except Exception as e:
            logger.warning(f"literal fallback after an empty search failed: {e}")
            terms, mentions = [], []
        return {
            "output": _empty_search_output(query, miss, terms, mentions),
            "rag_sources": [],
            "no_hits": True,
        }

    # Retrieved document text is untrusted input (prompt-injection surface), so
    # it keeps the same framing here as on the injection path — a tool result
    # is not a licence to drop the marker.
    from src.citations import CITATION_RULE
    from src.prompt_security import UNTRUSTED_CONTEXT_HEADER
    from src.rag_config import effective_config
    from src.rag_gates import sufficiency_note

    coverage_note = await asyncio.to_thread(
        sufficiency_note, effective_config(None), query, sources, owner
    )

    # The `[filename]` label on each section reads like a path, and the model has
    # a read_file tool that takes paths — so it tries to open the document to get
    # the parts retrieval didn't return, burns rounds on `not found`, and answers
    # from the web instead of the knowledge base. Say plainly that the label is
    # not a path, and point at the move that actually works. Adjacent to the data
    # (like the figure-embed rule), because a distant system line doesn't hold.
    # Outside the SUPPLIED_CONTEXT markers: this is our instruction, not
    # retrieved text, and must not sit where untrusted content could imitate it.
    return {
        "output": (
            f"{UNTRUSTED_CONTEXT_HEADER}\n"
            "Source: retrieved documents\n\n"
            "The [n] name on each section is its source number and the indexed "
            "document it came from. The name is a label, NOT a file path: these "
            "documents live only in the search index, so read_file/glob/ls cannot "
            "open them and will report 'not found'. To see more of a document, use "
            "read_knowledge with its name (outline first, then the sections you need), "
            "or call search_knowledge again with wording aimed at the part you want.\n\n"
            "Tables and lists you build from these passages may contain only columns "
            "and entries that the passages actually state. Leave a missing value "
            "empty or mark it 'nicht hinterlegt' / 'not stored' — never fill it from "
            "general knowledge, and never put a source citation on anything the "
            "passages don't say.\n\n"
            + (
                f"Part of the knowledge base could not be searched ({miss.get('detail')}), so "
                "something may be missing from these passages.\n\n"
                if miss.get("cause") == "partial"
                else ""
            )
            + (coverage_note + "\n\n" if coverage_note else "")
            + (CITATION_RULE + "\n\n" if any(s.get("n") for s in sources) else "")
            + "<<<SUPPLIED_CONTEXT>>>\n"
            f"{block}\n"
            "<<<END_SUPPLIED_CONTEXT>>>"
        ),
        "rag_sources": sources,
    }


def _empty_search_output(query: str, miss: Dict, terms: List[str], mentions: List[str]) -> str:
    """What the model reads when a search found nothing. The cause decides what it may
    conclude: a broken search says nothing about what is stored, a miss does. The
    literal lookup already ran here, so the model needn't spend rounds on it."""
    cause = miss.get("cause")
    if cause == "engine_error":
        lead = (
            f"The knowledge search failed ({miss.get('detail')}), so this says nothing about "
            f'whether the documents cover "{query}". Do NOT tell the user that nothing is '
            "stored: tell them the knowledge search is unavailable right now."
        )
    elif cause == "no_bases":
        return (
            "No knowledge base is available for this chat, so nothing could be searched. "
            "Tell the user; do not present general knowledge as their documentation."
        )
    elif cause == "below_threshold":
        lead = (
            f'The search returned {miss.get("candidates")} passage(s) for "{query}", but none '
            "is relevant enough to use."
        )
    else:
        lead = f'The knowledge base returned no passage for "{query}".'
    if mentions:
        from src.prompt_security import UNTRUSTED_CONTEXT_HEADER

        return (
            f"{lead} The key terms do occur literally in these places. If one fits the "
            "question, open that document with read_knowledge; if none does, tell the user "
            "that nothing on this is stored. Do NOT fill the gap from general knowledge.\n\n"
            f"{UNTRUSTED_CONTEXT_HEADER}\n<<<SUPPLIED_CONTEXT>>>\n"
            + "\n".join(mentions)
            + "\n<<<END_SUPPLIED_CONTEXT>>>"
        )
    if cause == "engine_error":
        return lead
    looked_up = f" ({', '.join(terms)})" if terms else ""
    return (
        f"{lead} The key terms{looked_up} don't occur literally anywhere either. Try at most "
        "one more search with a synonym; if that is empty too, tell the user that nothing on "
        "this is stored in the knowledge base. Do NOT fill the gap from general knowledge "
        "and present it as their documentation."
    )


def _search_one_document(query: str, document: str, top_k, session_id, owner=None):
    """search_knowledge pinned to one document: the same relevance gates as the
    ordinary path, run against that document's base with a source filter."""
    from src.chat_processor import ChatProcessor
    from src.rag_navigate import resolve_document

    base, manager, row = resolve_document(document, user=owner)
    processor = ChatProcessor(None, rag_base_id=base["id"])
    found, block = processor.retrieve(
        query,
        _manager=manager,
        citation_session=session_id,
        sources=[row["source"]],
        top_k=top_k,
    )
    # Same provenance prefixing the multi-base path applies (chunk ids are only
    # unique within one base).
    for source in found:
        source["rag_id"] = base["id"]
        source["rag_name"] = base.get("name")
        for key in ("_id", "_anchor_id", "_source"):
            if source.get(key) is not None:
                source[key] = f"{base['id']}:{source[key]}"
    return found, block, getattr(processor, "last_miss", {}) or {}


def _knowledge_args(content) -> Dict:
    args = _parse_tool_args(content)
    return args if isinstance(args, dict) else {}


async def do_list_knowledge(content: str, owner: Optional[str] = None) -> Dict:
    """`list_knowledge` — which documents the knowledge base holds."""
    from src.rag_navigate import list_knowledge

    try:
        args = _knowledge_args(content)
    except ValueError:
        args = {"query": str(content or "").strip()}
    try:
        out = await asyncio.to_thread(list_knowledge, str(args.get("query") or ""), owner)
    except Exception as e:
        logger.error(f"list_knowledge failed: {e}")
        return {"error": str(e), "exit_code": 1}
    return {"output": out, "exit_code": 0}


async def do_read_knowledge(
    content: str, session_id: Optional[str] = None, owner: Optional[str] = None
) -> Dict:
    """`read_knowledge` — a document's outline, or the verbatim text of a
    section / page range / time range (paged via `offset`)."""
    from src.rag_navigate import NavigationError, read_knowledge

    try:
        args = _knowledge_args(content)
    except ValueError as e:
        return {"error": f"Invalid JSON arguments: {e}", "exit_code": 1}
    try:
        text, sources, label = await asyncio.to_thread(read_knowledge, args, session_id, owner)
    except NavigationError as e:
        return {"error": str(e), "exit_code": 1}
    except Exception as e:
        logger.error(f"read_knowledge failed: {e}")
        return {"error": str(e), "exit_code": 1}
    if not sources:
        # The outline: our own listing of the document's structure.
        return {"output": text, "rag_sources": [], "label": label, "exit_code": 0}
    from src.citations import CITATION_RULE
    from src.prompt_security import UNTRUSTED_CONTEXT_HEADER

    status, _, body = text.partition("\n\n")
    return {
        "output": (
            f"{UNTRUSTED_CONTEXT_HEADER}\n"
            "Source: knowledge-base document, read verbatim\n\n"
            f"{status}\n\n"
            "Answer only from what this text states; anything it does not cover is "
            "'nicht hinterlegt' / 'not stored'.\n\n"
            + (CITATION_RULE + "\n\n" if any(s.get("n") for s in sources) else "")
            + "<<<SUPPLIED_CONTEXT>>>\n"
            f"{body}\n"
            "<<<END_SUPPLIED_CONTEXT>>>"
        ),
        "rag_sources": sources,
        "label": label,
        "exit_code": 0,
    }


async def do_grep_knowledge(content: str, owner: Optional[str] = None) -> Dict:
    """`grep_knowledge` — exact term lookup across the knowledge base."""
    from src.rag_navigate import NavigationError, grep_knowledge

    try:
        args = _knowledge_args(content)
    except ValueError:
        args = {"pattern": str(content or "").strip()}
    try:
        out = await asyncio.to_thread(grep_knowledge, args, owner)
    except NavigationError as e:
        return {"error": str(e), "exit_code": 1}
    except Exception as e:
        logger.error(f"grep_knowledge failed: {e}")
        return {"error": str(e), "exit_code": 1}
    empty = "does not occur literally" in out or out.startswith("The term lookup failed")
    return {"output": out, "exit_code": 0, **({"no_hits": True} if empty else {})}


# ---------------------------------------------------------------------------
# Shared uploaded skills — read_skill tool
# ---------------------------------------------------------------------------


def _skill_matches_query(skill_meta: dict, query: str) -> bool:
    """Cheap relevance check: does the user's task overlap the skill's trigger
    text (name + description)? Word-level overlap so a spreadsheet request hits
    the 'xlsx' skill without a full embedding pass."""
    import re as _re

    q = (query or "").lower()
    if not q:
        return False
    tokens = {t for t in _re.split(r"[^a-z0-9]+", q) if len(t) > 3}
    if not tokens:
        return False
    hay = (skill_meta.get("name", "") + " " + skill_meta.get("description", "")).lower()
    hay_tokens = {t for t in _re.split(r"[^a-z0-9]+", hay) if len(t) > 3}
    # Direct name mention, or a couple of shared significant words.
    if skill_meta.get("name", "").lower() in q:
        return True
    overlap = tokens & hay_tokens
    return len(overlap) >= 2


async def do_browse_skills(
    content: str,
    owner: Optional[str] = None,
    workspace: Optional[str] = None,
    disabled_tools: Optional[set] = None,
    session_id: Optional[str] = None,
) -> Dict:
    """List the user's enabled skills and, for any that match the task, inline
    their full instructions so the model can follow them immediately.

    No longer offered to the model: the skill library is listed in the context
    (src/skill_menu.py) and loaded with read_skill. Kept so a call from an
    older conversation or a fenced block still gets an answer. Accepts an optional
    `{"query": "..."}` (the user's task) used to decide which skills to expand.
    For matched skills that ship a bundle (references/scripts), the bundle is
    materialized into the workspace so the model can run those scripts — many
    skills (e.g. xlsx's recalc.py) require them.
    """
    query = ""
    raw = (content or "").strip()
    if raw.startswith("{"):
        try:
            args = _parse_tool_args(raw)
            query = str(args.get("query") or args.get("task") or "").strip()
        except ValueError:
            query = ""
    elif raw:
        query = raw

    try:
        from services.memory import shared_skills

        enabled = shared_skills.enabled_skills()
    except Exception as e:
        logger.error(f"browse_skills failed: {e}")
        return {"error": f"Could not list skills: {e}", "exit_code": 1}

    # Built-in methods for Talos's own features (src/system_skills.py) join the
    # matching on equal terms — several may fit one task, and all that fit are
    # expanded. They are not listed by name: they are not the user's library.
    from src import system_skills

    system_matched = system_skills.matches(query, disabled_tools) if query else []

    if not enabled and not system_matched:
        return {"results": "No skills are enabled. Proceed with the task normally."}

    # Decide which skills to expand fully. With a query, expand the matches;
    # with no usable query, expand everything when the library is small so the
    # forced call still surfaces the method (the common single-skill case).
    matched = [s for s in enabled if _skill_matches_query(s, query)]
    if enabled and not matched and (not query or len(enabled) <= 2):
        matched = list(enabled)
    matched = matched + [dict(s, system=True) for s in system_matched]

    lines = ["## Your enabled skills"] if enabled else ["## Skills"]
    for s in sorted(enabled, key=lambda x: x["name"]):
        lines.append(f"- {s['name']}: {s['description']}")

    expanded = []
    bundle_notes = []
    for s in sorted(matched, key=lambda x: x["name"]):
        if s.get("system"):
            builtin = system_skills.get(s["name"])
            if builtin:
                expanded.append(f"### SKILL: {s['name']}\n{builtin['content']}")
            continue
        try:
            full = shared_skills.get_skill(s["name"])
        except Exception as e:
            logger.warning(f"browse_skills expand failed for {s['name']}: {e}")
            continue
        if full and full.get("content"):
            expanded.append(f"### SKILL: {s['name']}\n{full['content']}")
        # Materialize any bundled files (references/scripts) so the model can
        # actually run them — the skill's instructions reference them by path.
        if full and full.get("file_paths"):
            paths = full["file_paths"]
            try:
                dest = await _place_skill_bundle(
                    s["name"], owner=owner, session_id=session_id, workspace=workspace
                )
            except Exception as e:
                logger.warning(f"browse_skills: placing the bundle of {s['name']} failed: {e}")
                bundle_notes.append(
                    f"- `{s['name']}`: the bundle could not be copied into the workspace; "
                    "load the files it needs with read_skill name + path."
                )
                dest = None
            if dest:
                # Point at a couple of representative scripts rather than dumping
                # all (a deep bundle can be dozens of files).
                scripts = [p for p in paths if p.lower().endswith(".py")][:6]
                script_hint = (
                    "e.g. " + "; ".join(f"`python {dest}/{p}`" for p in scripts) if scripts else ""
                )
                bundle_notes.append(
                    f"- `{s['name']}`: {len(paths)} bundled file(s) written to "
                    f"`{dest}`. The skill's paths (e.g. `scripts/...`) are relative to "
                    f"that directory. {script_hint}".rstrip()
                )

    if expanded:
        lines.append(
            "\nOne or more skills fit this task. Their full instructions follow; work "
            "the way they describe, unless the user asks for something different:"
        )
        lines.append("\n\n".join(expanded))
        if bundle_notes:
            lines.append(
                "\nBundled files for these skills have been placed in the workspace. "
                "Use these exact paths (do NOT expect the scripts at a bare "
                "`scripts/` path):\n" + "\n".join(bundle_notes)
            )
    else:
        lines.append(
            "\nNone of these skills clearly matches the task. If one does, load it "
            "with read_skill; otherwise proceed normally."
        )
    return {"results": "\n".join(lines)}


async def _place_skill_bundle(
    name: str,
    *,
    owner: Optional[str],
    session_id: Optional[str],
    workspace: Optional[str],
) -> Optional[str]:
    """Put a library skill's bundle (SKILL.md, scripts, templates) where the
    agent's bash and python run, and return that folder's path, or None when
    there is nowhere to put it.

    With the sandbox on, the scripts run in the talos-sandbox container, which
    cannot see the app's disk, so the bundle goes into the chat's sandbox
    workspace under skills/<name>. Writing it to the app's workspace folder
    instead left every bundled script (xlsx recalc.py and the like) missing for
    the agent. Without the sandbox, the app's workspace folder is where the
    tools run, as before."""
    from services.memory import shared_skills
    from src.sandbox_client import sandbox_enabled, unpack_zip_in_sandbox

    if sandbox_enabled() and session_id:
        exported = shared_skills.export_bundle(name)
        if not exported:
            return None
        skill_name, data = exported
        result = await unpack_zip_in_sandbox(
            owner=owner, session_id=session_id, dest="skills", zip_bytes=data
        )
        if result.get("exit_code"):
            raise RuntimeError(result.get("error") or "unpack failed")
        base = str(result.get("path") or "skills").rstrip("/")
        return f"{base}/{skill_name}"
    if workspace:
        import os as _os

        dest = _os.path.join(workspace, "skills", name)
        shared_skills.materialize(name, dest)
        return dest
    return None


BUNDLE_NOT_PLACED = (
    "\n\nThe bundle could not be copied into the workspace. Load the files the "
    "skill needs with read_skill name + path and write them yourself."
)


# Closes every loaded skill. The skill is the established method; the user's
# own request still decides where they differ.
LOADED_SKILL_NOTE = (
    "\n\n[Skill loaded. Work the way it describes, unless the user asks for "
    "something different. Other skills can be loaded alongside it when the task "
    "spans several.]"
)


def _read_learned_skill(name: str, path: str, owner: Optional[str]) -> Optional[Dict]:
    """A learned skill (services/memory/skills.py) by name, or one of its files.

    Learned skills are listed in the same skill library as the shared ones
    (src/skill_menu.py), so read_skill loads them too: the user's own first,
    then global ones. None when there is no listed learned skill of that name.
    """
    from src.skill_menu import learned_entries

    if name not in {e["name"] for e in learned_entries(owner)}:
        return None
    try:
        from services.memory.skills import SkillsManager
        from src.constants import DATA_DIR

        sm = SkillsManager(DATA_DIR)
        for who in [owner, None] if owner else [None]:
            if path:
                text = sm.read_skill_reference(name, path, owner=who)
                if text is not None:
                    return {"results": f"=== {name} / {path} ===\n{text}"}
            else:
                text = sm.read_skill_md(name, owner=who)
                if text is not None:
                    sm.record_use(name, owner=who)
                    return {"results": f"=== SKILL: {name} ===\n{text}" + LOADED_SKILL_NOTE}
    except Exception as e:
        logger.warning(f"read_skill: learned skill {name!r} failed: {e}")
        return {"error": f"Could not load skill {name!r}: {e}", "exit_code": 1}
    if path:
        return {"error": f"No file {path!r} in skill {name!r}.", "exit_code": 1}
    return None


async def do_read_skill(
    content: str,
    owner: Optional[str] = None,
    workspace: Optional[str] = None,
    session_id: Optional[str] = None,
) -> Dict:
    """Load a shared (user-uploaded) skill by name, or one of its bundle files.

    Accepts `{"name": "...", "path": "..."}` JSON args, or fenced content with
    the skill name on line 1 and an optional bundle-file path on line 2.
    Without `path`: returns the full SKILL.md, lists bundled files, and (when a
    workspace is available) materializes the whole bundle to disk so bash/python
    can run its scripts. With `path`: returns that bundled file's content.
    Only skills the admins have ENABLED are readable — a disabled skill
    behaves as if it doesn't exist, matching the injected index.
    """
    raw = (content or "").strip()
    name, path = "", ""
    if raw.startswith("{"):
        try:
            args = _parse_tool_args(raw)
            name = str(args.get("name") or args.get("skill") or "").strip()
            path = str(args.get("path") or "").strip()
        except ValueError:
            return {"error": "Invalid JSON arguments", "exit_code": 1}
    else:
        lines = raw.splitlines()
        name = lines[0].strip() if lines else ""
        path = lines[1].strip() if len(lines) > 1 else ""
    if not name:
        return {"error": "name is required (the skill's name from the skills list)", "exit_code": 1}

    # System skills (src/system_skills.py) first: the methods behind Talos's
    # own features. Always readable — no admin switch, no user toggle — and,
    # like library skills, as many per turn as the work needs.
    from src import system_skills

    system = system_skills.get(name)
    if system is not None:
        if path:
            data = system_skills.get_file(system["name"], path)
            if data is None:
                listing = ", ".join(system["file_paths"]) or "(no bundled files)"
                return {
                    "error": f"No file {path!r} in skill {system['name']!r}. Bundled files: {listing}",
                    "exit_code": 1,
                }
            return {
                "results": f"=== {system['name']} / {path} ===\n{data.decode('utf-8', 'replace')}"
            }
        listing = "\n".join(f"  - {p}" for p in system["file_paths"])
        return {
            "results": (
                f"=== SKILL: {system['name']} ===\n{system['content']}"
                + (
                    f"\n\nBundled files (load one with read_skill name + path):\n{listing}"
                    if listing
                    else ""
                )
                + LOADED_SKILL_NOTE
            )
        }

    try:
        from services.memory import shared_skills

        enabled = {s["name"] for s in shared_skills.enabled_skills()}
        skill = shared_skills.get_skill(name)
    except Exception as e:
        logger.error(f"read_skill failed: {e}")
        return {"error": f"Could not load skill: {e}", "exit_code": 1}

    if skill is None or skill["name"] not in enabled:
        learned = _read_learned_skill(name, path, owner)
        if learned is not None:
            return learned
        from src.skill_menu import menu_entries

        available = ", ".join(e["name"] for e in menu_entries(owner)) or "(none)"
        return {
            "error": f"No skill named {name!r} in your skill library. Available: {available}",
            "exit_code": 1,
        }

    # Level 2: a single bundled reference/script file.
    if path:
        data = shared_skills.get_skill_file(skill["name"], path)
        if data is None:
            listing = ", ".join(skill.get("file_paths") or []) or "(no bundled files)"
            return {
                "error": f"No file {path!r} in skill {skill['name']!r}. Bundled files: {listing}",
                "exit_code": 1,
            }
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return {
                "results": (
                    f"{path} is a binary file ({len(data)} bytes). It has been "
                    "materialized in the workspace (load the skill without a path "
                    "first if it isn't) — use bash/python to work with it."
                )
            }
        return {"results": f"=== {skill['name']} / {path} ===\n{text}"}

    # Level 1: the SKILL.md itself (+ bundle listing / materialization).
    extra = ""
    file_paths = skill.get("file_paths") or []
    if file_paths:
        listing = "\n".join(f"  - {p}" for p in file_paths)
        extra = (
            f"\n\nBundled files (load one with read_skill name + path when the "
            f"skill refers to it):\n{listing}"
        )
        try:
            dest = await _place_skill_bundle(
                skill["name"], owner=owner, session_id=session_id, workspace=workspace
            )
        except Exception as e:
            logger.warning(f"read_skill: placing the bundle failed: {e}")
            dest = None
            extra += BUNDLE_NOT_PLACED
        if dest:
            extra += (
                f"\n\nThe full bundle (incl. scripts) is on disk at: {dest}\n"
                "Run its scripts from there with bash/python when the skill says to; "
                "where the skill names a script by a relative path such as "
                "scripts/x.py, it is under that folder."
            )
    return {
        "results": (
            f"=== SKILL: {skill['name']} ===\n{skill['content']}{extra}" + LOADED_SKILL_NOTE
        )
    }


async def do_create_skill(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """Create or update a shared skill FROM the agent (skill-creator support).

    Args (JSON):
      - `source_dir`: a workspace folder the agent built, holding SKILL.md plus
        any references/scripts. The whole folder is packaged as the skill's
        bundle (this is the normal path — it captures scripts/references).
      - `content`: alternatively, the full SKILL.md text for a single-file skill.
      - `name`: optional; otherwise taken from the SKILL.md frontmatter.

    Admin-only (gated in tool_execution): the skill library is administered.
    The saved skill lands in the library switched OFF — an admin turns it on in
    Settings → Skills, which activates it for everyone. This is the write
    counterpart to read_skill/browse_skills, so a skill that teaches skill
    authoring can actually produce a new skill on Talos.
    """
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    from services.memory import shared_skills

    source_dir = str(args.get("source_dir") or args.get("dir") or "").strip().strip("/")
    inline = args.get("content")

    try:
        if source_dir:
            import io
            import zipfile

            from src.sandbox_client import download_workspace_zip

            raw = await download_workspace_zip(owner=owner, session_id=session_id)
            prefix = source_dir + "/"
            bundle_files: Dict[str, bytes] = {}
            skill_md = None
            total = 0
            with zipfile.ZipFile(io.BytesIO(raw)) as zf:
                for info in zf.infolist():
                    nm = info.filename.replace("\\", "/")
                    if info.is_dir() or not nm.startswith(prefix):
                        continue
                    rel = nm[len(prefix) :]
                    if not rel:
                        continue
                    data = zf.read(info)
                    if rel.lower() == "skill.md":
                        try:
                            skill_md = data.decode("utf-8")
                        except UnicodeDecodeError:
                            return {"error": "SKILL.md is not valid UTF-8", "exit_code": 1}
                        continue
                    safe = shared_skills._safe_bundle_path(rel)
                    if safe is None:
                        continue
                    total += len(data)
                    if (
                        len(data) > shared_skills.MAX_BUNDLE_FILE_BYTES
                        or total > shared_skills.MAX_BUNDLE_TOTAL_BYTES
                        or len(bundle_files) >= shared_skills.MAX_BUNDLE_FILES
                    ):
                        return {
                            "error": "Skill bundle exceeds size/file limits; trim the folder.",
                            "exit_code": 1,
                        }
                    bundle_files[safe] = data
            if skill_md is None:
                return {
                    "error": f"No SKILL.md found in workspace folder {source_dir!r}. "
                    "Create it there first (with a name + description frontmatter).",
                    "exit_code": 1,
                }
            meta = shared_skills.save_skill(skill_md, uploader=owner, bundle_files=bundle_files)
        elif isinstance(inline, str) and inline.strip():
            meta = shared_skills.save_skill(inline, uploader=owner)
        else:
            return {
                "error": "Provide either source_dir (a workspace folder containing "
                "SKILL.md) or content (the full SKILL.md text).",
                "exit_code": 1,
            }
    except PermissionError as e:
        return {"error": str(e), "exit_code": 1}
    except ValueError as e:
        return {"error": str(e), "exit_code": 1}
    except Exception as e:
        logger.error(f"create_skill failed: {e}")
        return {"error": f"Could not save skill: {e}", "exit_code": 1}

    return {
        "results": (
            f"Saved shared skill `{meta['name']}` ({meta.get('files', 0)} bundled "
            "file(s)) into the skill library. It is switched OFF until an admin "
            "enables it in Settings → Skills, which turns it on for every user."
        )
    }


# ---------------------------------------------------------------------------
# Skills management tool
# ---------------------------------------------------------------------------


async def do_manage_skills(content: str, owner: Optional[str] = None) -> Dict:
    """Handle manage_skills tool calls.

    SKILL.md-backed CRUD with progressive disclosure (Hermes-style). Actions:

      list / index               — Level 0: name + description summary.
      view {name}                — Level 1: full SKILL.md.
      view_ref {name, path}      — Level 2: a sub-file under the skill dir.
      add  {name, description, when_to_use, procedure[], pitfalls[],
            verification[], tags[], category, status}
                                 — Create a new skill (draft by default).
      patch {name, old_string, new_string}
                                 — Token-efficient surgical edit on the
                                   raw SKILL.md text. Fails on ambiguous
                                   `old_string` (multiple matches).
      edit  {name, content}      — Replace the entire SKILL.md.
      publish {name}             — Flip status: draft -> published.
      delete {name}              — Remove the skill directory.
      search {query}             — Relevance match on published skills.
    """
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = (args.get("action") or "").lower()
    from services.memory.skill_format import Skill, slugify
    from services.memory.skills import SkillsManager
    from src.constants import DATA_DIR

    sm = SkillsManager(DATA_DIR)

    # Accept legacy `skill_id` as an alias for `name`.
    name = (args.get("name") or args.get("skill_id") or "").strip()

    if action in ("list", "index", ""):
        all_skills = sm.load(owner=owner)
        if not all_skills:
            return {"results": "No skills yet. Create one with action='add'."}
        published = [s for s in all_skills if s.get("status") == "published"]
        drafts = [s for s in all_skills if s.get("status") == "draft"]
        lines = []
        if published:
            lines.append("## Published")
            for s in sorted(published, key=lambda x: x["name"]):
                lines.append(
                    f"- **{s['name']}** ({s.get('category', 'general')}): {s.get('description', '')}"
                )
        if drafts:
            lines.append("\n## Drafts")
            for s in sorted(drafts, key=lambda x: x["name"]):
                lines.append(f"- **{s['name']}** [draft]: {s.get('description', '')}")
        return {"results": "\n".join(lines) if lines else "No skills yet."}

    if action == "view":
        if not name:
            return {"error": "name is required for view", "exit_code": 1}
        md = sm.read_skill_md(name, owner=owner)
        if md is None:
            return {"error": f"Skill {name!r} not found", "exit_code": 1}
        return {"results": md}

    if action == "view_ref":
        if not name:
            return {"error": "name is required for view_ref", "exit_code": 1}
        ref = (args.get("path") or "").strip()
        if not ref:
            return {"error": "path is required for view_ref", "exit_code": 1}
        text = sm.read_skill_reference(name, ref, owner=owner)
        if text is None:
            return {"error": f"Reference {ref!r} not found under {name!r}", "exit_code": 1}
        return {"results": text}

    if action == "add":
        if not name:
            return {
                "error": "name is required for add. Provide the exact slug the user should see, then report the returned name.",
                "exit_code": 1,
            }
        proc = args.get("procedure")
        if proc is None:
            proc = args.get("steps") or []
        if not proc and not args.get("body_extra") and not args.get("solution"):
            return {"error": "procedure (or solution body) is required", "exit_code": 1}
        entry = sm.add_skill(
            name=args.get("name"),
            description=(args.get("description") or args.get("title") or "").strip(),
            category=args.get("category") or "general",
            tags=args.get("tags") or [],
            platforms=args.get("platforms") or [],
            requires_toolsets=args.get("requires_toolsets") or [],
            fallback_for_toolsets=args.get("fallback_for_toolsets") or [],
            when_to_use=(
                args.get("when_to_use")
                if args.get("when_to_use") is not None
                else args.get("problem", "")
            ),
            procedure=proc,
            pitfalls=args.get("pitfalls") or [],
            verification=args.get("verification") or [],
            status=args.get("status") or "draft",
            version=args.get("version") or "1.0.0",
            confidence=args.get("confidence", 0.8),
            source=args.get("source", "learned"),
            teacher_model=args.get("teacher_model"),
            owner=owner,
            title=args.get("title", ""),
            problem=args.get("problem", ""),
            solution=args.get("solution", ""),
            steps=args.get("steps") or [],
        )
        if entry.get("_deduped"):
            return {
                "results": (
                    f"A near-identical skill already exists: `{entry['name']}` — not creating "
                    f"a duplicate. View or edit it with action='view', name='{entry['name']}'."
                )
            }
        verify_hint = ""
        if entry.get("status") == "draft":
            verify_hint = (
                "\n\nThis skill is a DRAFT. Run through the procedure once to verify, "
                f"then publish with action='publish', name='{entry['name']}'."
            )
        return {
            "results": f"Created skill `{entry['name']}` — {entry.get('description', '')}{verify_hint}"
        }

    if action == "edit":
        if not name:
            return {"error": "name is required for edit", "exit_code": 1}
        new_content = args.get("content")
        if not isinstance(new_content, str) or not new_content.strip():
            return {"error": "content (full SKILL.md) is required for edit", "exit_code": 1}
        try:
            sk_new = Skill.from_markdown(new_content)
        except Exception as e:
            return {"error": f"Could not parse content as SKILL.md: {e}", "exit_code": 1}
        sk_new.name = slugify(sk_new.name or name)
        existing = sm.load(owner=owner)
        match = next((s for s in existing if s.get("name") == name), None)
        if not match:
            return {"error": f"Skill {name!r} not found", "exit_code": 1}
        if not sk_new.owner:
            sk_new.owner = match.get("owner") or owner
        ok = sm.update_skill(name, _skill_dump(sk_new), owner=owner)
        return (
            {"results": f"Edited skill `{sk_new.name}`."}
            if ok
            else {"error": "Update failed", "exit_code": 1}
        )

    if action == "patch":
        if not name:
            return {"error": "name is required for patch", "exit_code": 1}
        old = args.get("old_string")
        new_str = args.get("new_string", "")
        if not isinstance(old, str) or not old:
            return {"error": "old_string is required and must be non-empty", "exit_code": 1}
        md = sm.read_skill_md(name, owner=owner)
        if md is None:
            return {"error": f"Skill {name!r} not found", "exit_code": 1}
        count = md.count(old)
        if count == 0:
            return {"error": "old_string not found in SKILL.md", "exit_code": 1}
        if count > 1:
            return {
                "error": f"old_string is ambiguous (appears {count} times). Make it more specific.",
                "exit_code": 1,
            }
        new_md = md.replace(old, new_str, 1)
        try:
            sk_new = Skill.from_markdown(new_md)
        except Exception as e:
            return {"error": f"Patched content is not valid SKILL.md: {e}", "exit_code": 1}
        sk_new.name = slugify(sk_new.name or name)
        ok = sm.update_skill(name, _skill_dump(sk_new), owner=owner)
        return (
            {"results": f"Patched skill `{sk_new.name}`."}
            if ok
            else {"error": "Patch update failed", "exit_code": 1}
        )

    if action == "publish":
        if not name:
            return {"error": "name is required for publish", "exit_code": 1}
        all_skills = sm.load(owner=owner)
        match = next((s for s in all_skills if s.get("name") == name), None)
        if not match:
            return {"error": f"Skill {name!r} not found", "exit_code": 1}
        updates = {"status": "published"}
        if args.get("confidence") is not None:
            updates["confidence"] = max(0.0, min(1.0, float(args["confidence"])))
        sm.update_skill(name, updates, owner=owner)
        return {
            "results": f"✅ Published `{name}`. It now appears in the skills index for future turns."
        }

    if action == "delete":
        if not name:
            return {"error": "name is required for delete", "exit_code": 1}
        ok = sm.delete_skill(name, owner=owner)
        return (
            {"results": f"Deleted skill `{name}`."}
            if ok
            else {"error": f"Skill {name!r} not found", "exit_code": 1}
        )

    if action == "search":
        query = (args.get("query") or "").strip()
        if not query:
            return {"error": "query is required for search", "exit_code": 1}
        # Model-facing search: same rule as the prompt injection — the agent is
        # never pointed at an unreviewed draft.
        results = sm.get_relevant_skills(
            query, sm.load(owner=owner), max_items=5, published_only=True
        )
        if not results:
            return {"results": "No matching skills found."}
        lines = []
        for sk in results:
            proc = sk.get("procedure") or sk.get("steps") or []
            steps_str = " → ".join(proc[:5])
            lines.append(
                f"**{sk['name']}**: {sk.get('description', '')}\n  When: {sk.get('when_to_use', '')}\n  Steps: {steps_str}"
            )
        return {"results": "\n\n".join(lines)}

    return {
        "error": (
            f"Unknown action: {action!r}. "
            "Use one of: list, view, view_ref, add, edit, patch, publish, delete, search."
        ),
        "exit_code": 1,
    }


def _skill_dump(sk) -> Dict:
    """Translate a parsed Skill back into the kwargs `update_skill` expects."""
    return {
        "name": sk.name,
        "description": sk.description,
        "version": sk.version,
        "category": sk.category,
        "tags": sk.tags,
        "platforms": sk.platforms,
        "requires_toolsets": sk.requires_toolsets,
        "fallback_for_toolsets": sk.fallback_for_toolsets,
        "status": sk.status,
        "confidence": sk.confidence,
        "source": sk.source,
        "teacher_model": sk.teacher_model,
        "owner": sk.owner,
        "when_to_use": sk.when_to_use,
        "procedure": sk.procedure,
        "pitfalls": sk.pitfalls,
        "verification": sk.verification,
        "body_extra": sk.body_extra,
    }


# ---------------------------------------------------------------------------
# Endpoint management tool
# ---------------------------------------------------------------------------


async def do_manage_endpoints(content: str, owner: Optional[str] = None) -> Dict:
    """Manage model endpoints: list, add, delete, enable, disable."""
    from core.database import ModelEndpoint, SessionLocal

    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = args.get("action", "list")
    db = SessionLocal()
    try:
        if action == "list":
            eps = db.query(ModelEndpoint).all()
            items = [
                {"id": e.id, "name": e.name, "base_url": e.base_url, "is_enabled": e.is_enabled}
                for e in eps
            ]
            return {"response": f"{len(items)} endpoints", "endpoints": items, "exit_code": 0}

        elif action == "add":
            import uuid as _uuid

            name = args.get("name", "")
            base_url = args.get("base_url", "")
            api_key = args.get("api_key", "")
            if not base_url:
                return {"error": "base_url is required", "exit_code": 1}
            eid = str(_uuid.uuid4())[:8]
            from datetime import datetime

            ep = ModelEndpoint(
                id=eid,
                name=name or base_url,
                base_url=base_url,
                api_key=api_key,
                is_enabled=True,
                created_at=datetime.utcnow(),
                updated_at=datetime.utcnow(),
            )
            db.add(ep)
            db.commit()
            return {"response": f"Added endpoint '{name or base_url}' (id: {eid})", "exit_code": 0}

        elif action == "delete":
            eid = args.get("endpoint_id", "")
            ep = db.query(ModelEndpoint).filter(ModelEndpoint.id == eid).first()
            if not ep:
                return {"error": f"Endpoint {eid} not found", "exit_code": 1}
            name = ep.name
            db.delete(ep)
            db.commit()
            return {"response": f"Deleted endpoint '{name}'", "exit_code": 0}

        elif action in ("enable", "disable"):
            eid = args.get("endpoint_id", "")
            ep = db.query(ModelEndpoint).filter(ModelEndpoint.id == eid).first()
            if not ep:
                return {"error": f"Endpoint {eid} not found", "exit_code": 1}
            ep.is_enabled = action == "enable"
            db.commit()
            return {"response": f"Endpoint '{ep.name}' {action}d", "exit_code": 0}

        else:
            return {"error": f"Unknown action: {action}", "exit_code": 1}
    except Exception as e:
        logger.error(f"manage_endpoints error: {e}")
        return {"error": str(e), "exit_code": 1}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# MCP server management tool
# ---------------------------------------------------------------------------


async def do_manage_mcp(content: str, owner: Optional[str] = None) -> Dict:
    """Manage MCP servers: list, add, delete, enable, disable, reconnect."""
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = args.get("action", "list")

    if action == "list":
        mcp = get_mcp_manager()
        if not mcp:
            return {"response": "No MCP manager available", "servers": [], "exit_code": 0}
        from core.database import McpServer, SessionLocal

        db = SessionLocal()
        try:
            servers = db.query(McpServer).all()
            items = []
            for s in servers:
                st = mcp.get_server_status(s.id)
                status = st.get("status", "disconnected")
                tool_count = st.get("tool_count", 0)
                items.append(
                    {
                        "id": s.id,
                        "name": s.name,
                        "transport": s.transport,
                        "is_enabled": s.is_enabled,
                        "status": status,
                        "tool_count": tool_count,
                    }
                )
            return {"response": f"{len(items)} MCP servers", "servers": items, "exit_code": 0}
        finally:
            db.close()

    elif action == "add":
        import uuid as _uuid
        from datetime import datetime

        from core.database import McpServer, SessionLocal

        name = args.get("name", "")
        command = args.get("command", "")
        cmd_args = args.get("args", [])
        env = args.get("env", {})
        if not name or not command:
            return {"error": "name and command are required", "exit_code": 1}
        sid = str(_uuid.uuid4())[:8]
        db = SessionLocal()
        try:
            srv = McpServer(
                id=sid,
                name=name,
                transport="stdio",
                command=command,
                args=json.dumps(cmd_args) if isinstance(cmd_args, list) else cmd_args,
                env=json.dumps(env) if isinstance(env, dict) else env,
                is_enabled=True,
                created_at=datetime.utcnow(),
                updated_at=datetime.utcnow(),
            )
            db.add(srv)
            db.commit()
        finally:
            db.close()
        # Try to connect
        mcp = get_mcp_manager()
        tool_count = 0
        if mcp:
            try:
                await mcp.connect_server(
                    sid,
                    name,
                    "stdio",
                    command=command,
                    args=cmd_args if isinstance(cmd_args, list) else json.loads(cmd_args),
                    env=env if isinstance(env, dict) else json.loads(env),
                )
                st = mcp.get_server_status(sid)
                tool_count = st.get("tool_count", 0)
            except Exception as e:
                logger.warning(f"MCP connect failed for {name}: {e}")
        return {"response": f"Added MCP server '{name}' ({tool_count} tools)", "exit_code": 0}

    elif action == "delete":
        sid = args.get("server_id", "")
        from core.database import McpServer, SessionLocal

        db = SessionLocal()
        try:
            srv = db.query(McpServer).filter(McpServer.id == sid).first()
            if not srv:
                return {"error": f"Server {sid} not found", "exit_code": 1}
            name = srv.name
            mcp = get_mcp_manager()
            if mcp:
                try:
                    await mcp.disconnect_server(sid)
                except Exception:
                    pass
            db.delete(srv)
            db.commit()
            return {"response": f"Deleted MCP server '{name}'", "exit_code": 0}
        finally:
            db.close()

    elif action == "reconnect":
        sid = args.get("server_id", "")
        mcp = get_mcp_manager()
        if not mcp:
            return {"error": "MCP manager not available", "exit_code": 1}
        try:
            await mcp.disconnect_server(sid)
            from core.database import McpServer, SessionLocal

            db2 = SessionLocal()
            try:
                srv = db2.query(McpServer).filter(McpServer.id == sid).first()
                if srv:
                    _args = json.loads(srv.args) if srv.args else []
                    _env = json.loads(srv.env) if srv.env else {}
                    await mcp.connect_server(
                        server_id=sid,
                        name=srv.name,
                        transport=srv.transport,
                        command=srv.command,
                        args=_args,
                        env=_env,
                        url=srv.url,
                    )
                    st = mcp.get_server_status(sid)
                    return {
                        "response": f"Reconnected '{srv.name}' ({st.get('tool_count', 0)} tools)",
                        "exit_code": 0,
                    }
                return {"error": f"Server {sid} not found", "exit_code": 1}
            finally:
                db2.close()
        except Exception as e:
            return {"error": str(e), "exit_code": 1}

    elif action in ("enable", "disable"):
        sid = args.get("server_id", "")
        from core.database import McpServer, SessionLocal

        db = SessionLocal()
        try:
            srv = db.query(McpServer).filter(McpServer.id == sid).first()
            if not srv:
                return {"error": f"Server {sid} not found", "exit_code": 1}
            srv.is_enabled = action == "enable"
            db.commit()
            return {"response": f"MCP server '{srv.name}' {action}d", "exit_code": 0}
        finally:
            db.close()

    elif action == "list_tools":
        mcp = get_mcp_manager()
        if not mcp:
            return {"response": "No MCP manager", "tools": [], "exit_code": 0}
        tools = mcp.get_all_tools()
        items = [
            {
                "name": t["name"],
                "server": t["server_name"],
                "description": t.get("description", "")[:100],
            }
            for t in tools
        ]
        return {"response": f"{len(items)} MCP tools available", "tools": items, "exit_code": 0}

    else:
        return {"error": f"Unknown action: {action}", "exit_code": 1}


# ---------------------------------------------------------------------------
# API token management tool
# ---------------------------------------------------------------------------


async def do_manage_tokens(content: str, owner: Optional[str] = None) -> Dict:
    """Manage API tokens: list, create, delete."""
    from core.database import ApiToken, SessionLocal

    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = args.get("action", "list")
    db = SessionLocal()
    try:
        if action == "list":
            tokens = db.query(ApiToken).all()
            items = [
                {
                    "id": t.id,
                    "name": t.name,
                    "token_prefix": t.token_prefix + "...",
                    "is_active": t.is_active,
                }
                for t in tokens
            ]
            return {"response": f"{len(items)} API tokens", "tokens": items, "exit_code": 0}

        elif action == "create":
            import secrets
            import uuid as _uuid
            from datetime import datetime

            import bcrypt

            name = args.get("name", "API Token")
            raw_token = secrets.token_urlsafe(32)
            token_hash = bcrypt.hashpw(raw_token.encode(), bcrypt.gensalt()).decode()
            tid = str(_uuid.uuid4())[:8]
            t = ApiToken(
                id=tid,
                name=name,
                token_hash=token_hash,
                token_prefix=raw_token[:8],
                is_active=True,
                created_at=datetime.utcnow(),
                updated_at=datetime.utcnow(),
            )
            db.add(t)
            db.commit()
            return {"response": f"Created token '{name}'", "token": raw_token, "exit_code": 0}

        elif action == "delete":
            tid = args.get("token_id", "")
            t = db.query(ApiToken).filter(ApiToken.id == tid).first()
            if not t:
                return {"error": f"Token {tid} not found", "exit_code": 1}
            name = t.name
            db.delete(t)
            db.commit()
            return {"response": f"Deleted token '{name}'", "exit_code": 0}

        else:
            return {"error": f"Unknown action: {action}", "exit_code": 1}
    except Exception as e:
        logger.error(f"manage_tokens error: {e}")
        return {"error": str(e), "exit_code": 1}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Document management tool (delete, list, organize)
# ---------------------------------------------------------------------------


async def do_manage_documents(content: str, owner: Optional[str] = None) -> Dict:
    """Manage documents: list, read/view/open, delete, tidy.

    Output format mirrors `manage_session`: list rows include a
    clickable `[Title](#document-<id>)` anchor + relative timestamps
    so the user can click straight from chat to open the editor.
    """
    from datetime import datetime, timezone

    from core.database import Document, SessionLocal

    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = args.get("action", "list")
    db = SessionLocal()

    def _rel(ts):
        if not ts:
            return "never"
        try:
            now = datetime.now(timezone.utc) if ts.tzinfo is not None else datetime.utcnow()
            diff = (now - ts).total_seconds()
        except Exception:
            return "unknown"
        if diff < 60:
            return "just now"
        if diff < 3600:
            return f"{int(diff / 60)}m ago"
        if diff < 86400:
            return f"{int(diff / 3600)}h ago"
        if diff < 86400 * 7:
            return f"{int(diff / 86400)}d ago"
        return ts.strftime("%Y-%m-%d")

    try:
        if action == "list":
            q = db.query(Document).filter(Document.is_active == True)
            q = _owned_document_query(q, Document, owner)
            if args.get("search"):
                q = q.filter(Document.title.ilike(f"%{args['search']}%"))
            if args.get("language"):
                q = q.filter(Document.language == args["language"])
            docs = q.order_by(Document.updated_at.desc()).limit(args.get("limit", 50)).all()
            if not docs:
                msg = (
                    "No documents found"
                    + (f" matching '{args['search']}'" if args.get("search") else "")
                    + "."
                )
                return {"response": msg, "documents": [], "exit_code": 0}
            lines = []
            items = []
            for i, d in enumerate(docs):
                size = len(d.current_content or "")
                lang = d.language or "text"
                ts = getattr(d, "updated_at", None) or getattr(d, "created_at", None)
                marker = " ← most recent" if i == 0 else ""
                lines.append(
                    f"- [{d.title}](#document-{d.id}) — {lang}, {size} chars, updated {_rel(ts)}{marker}"
                )
                items.append({"id": d.id, "title": d.title, "language": lang, "size": size})
            header = (
                f"Found {len(docs)} document(s), sorted most-recent first. Click a title to open:"
            )
            return {
                "response": header + "\n" + "\n".join(lines),
                "documents": items,
                "exit_code": 0,
            }

        elif action in ("read", "view", "open", "get"):
            doc_id = args.get("document_id") or args.get("id") or args.get("uid")
            if not doc_id:
                return {"error": "Need document_id (use action=list to find one)", "exit_code": 1}
            doc = _get_owned_document(db, Document, doc_id, owner, active_only=True)
            if not doc:
                return {"error": f"Document '{doc_id}' not found", "exit_code": 1}
            body = doc.current_content or ""
            preview_limit = int(args.get("limit", MAX_READ_CHARS))
            truncated = len(body) > preview_limit
            preview = body[:preview_limit] + (
                f"\n... (truncated, {len(body)} chars total)" if truncated else ""
            )
            anchor = f"[{doc.title}](#document-{doc.id})"
            return {
                "response": f"{anchor} — click to open in editor.\n\n```{doc.language or ''}\n{preview}\n```",
                "document": {
                    "id": doc.id,
                    "title": doc.title,
                    "language": doc.language,
                    "size": len(body),
                    "content": preview,
                    "truncated": truncated,
                },
                "exit_code": 0,
            }

        elif action == "delete":
            doc_id = (
                args.get("document_id") or args.get("id") or args.get("uid") or _active_document_id
            )
            doc = None
            if doc_id:
                doc = _get_owned_document(db, Document, doc_id, owner)
            if not doc:
                # Fallback: most recently updated doc (likely what the user means)
                doc = _most_recent_owned_document(db, Document, owner, active_only=True)
            if not doc:
                return {"error": "No document to delete", "exit_code": 1}
            title = doc.title
            doc.is_active = False
            db.commit()
            if _active_document_id == doc.id:
                set_active_document(None)
            return {"response": f"Deleted document '{title}'", "exit_code": 0}

        elif action == "tidy":
            from src.document_actions import run_document_tidy

            result = await run_document_tidy(owner or "")
            return {"response": result, "exit_code": 0}

        else:
            return {"error": f"Unknown action: {action}", "exit_code": 1}
    except Exception as e:
        logger.error(f"manage_documents error: {e}")
        return {"error": str(e), "exit_code": 1}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Settings/preferences management tool
# ---------------------------------------------------------------------------


async def do_manage_settings(content: str, owner: Optional[str] = None) -> Dict:
    """Manage user settings and preferences."""
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}

    action = args.get("action", "list")

    from core.database import SessionLocal

    db = SessionLocal()
    try:
        # set/get/list/delete operate on the REAL app settings (the same store
        # the Settings panel writes), so changing a model / voice / search
        # engine / reminder channel from chat actually takes effect.
        from src.settings import DEFAULT_SETTINGS, load_settings, save_settings

        # Secrets/credentials the agent must NOT write — kept read-only (masked)
        # so API keys never flow through chat. User sets these in the panel.
        _SECRET_KEYS = {
            "app_public_url",
        }

        def _is_secret(k):
            # `token` must be a suffix, not a substring: otherwise the int
            # setting `agent_input_token_budget` (which even has a "token budget"
            # alias to set it from chat) is wrongly classified as a credential.
            return (
                k in _SECRET_KEYS
                or k.endswith("token")
                or any(t in k for t in ("api_key", "_key", "secret", "password"))
            )

        # Friendly aliases → real keys, so natural phrasing resolves.
        _ALIASES_SET = {
            "voice": "tts_voice",
            "tts voice": "tts_voice",
            "tts": "tts_enabled",
            "text to speech": "tts_enabled",
            "tts provider": "tts_provider",
            "speech speed": "tts_speed",
            "voice speed": "tts_speed",
            "stt": "stt_enabled",
            "speech to text": "stt_enabled",
            "transcription": "stt_enabled",
            "default model": "default_model",
            "chat model": "default_model",
            "default endpoint": "default_endpoint_id",
            "utility model": "utility_model",
            "research model": "research_model",
            "research max tokens": "research_max_tokens",
            "vision model": "vision_model",
            "vision": "vision_enabled",
            "image model": "image_model",
            "image quality": "image_quality",
            "image gen": "image_gen_enabled",
            "image generation": "image_gen_enabled",
            "reminder channel": "reminder_channel",
            "reminders": "reminder_channel",
            "ntfy topic": "reminder_ntfy_topic",
            "agent tool calls": "agent_max_tool_calls",
            "max tool calls": "agent_max_tool_calls",
            "agent timeout": "agent_stream_timeout_seconds",
            "stream timeout": "agent_stream_timeout_seconds",
            "token budget": "agent_input_token_budget",
            "input budget": "agent_input_token_budget",
            "hard max": "agent_input_token_hard_max",
            "token budget cap": "agent_input_token_hard_max",
            "input budget cap": "agent_input_token_hard_max",
        }

        def _resolve(k):
            k2 = (k or "").strip().lower()
            if k2 in DEFAULT_SETTINGS:
                return k2
            return _ALIASES_SET.get(k2, (k or "").strip())

        _ENUMS = {
            "image_quality": ["low", "medium", "high"],
            "reminder_channel": ["browser", "email", "ntfy"],
        }

        def _coerce(value, default):
            if isinstance(default, bool):
                return (
                    value
                    if isinstance(value, bool)
                    else str(value).strip().lower()
                    in ("true", "on", "yes", "1", "enable", "enabled")
                )
            if isinstance(default, int):
                return int(value)
            return value

        def _model_slug(value: str) -> str:
            import re as _re

            return _re.sub(r"[^a-z0-9]+", "", (value or "").lower())

        def _endpoint_model_from_cache(model_query: str):
            """Resolve friendly model text to an enabled endpoint + real model id.

            The Settings UI stores both `<prefix>_endpoint_id` and
            `<prefix>_model`; writing only the model leaves the runtime on the
            old endpoint. Prefer cached model lists so this stays fast/offline.
            """
            import json as _json
            import re as _re

            from core.database import ModelEndpoint

            wanted = (model_query or "").strip()
            wanted_slug = _model_slug(wanted)
            wanted_tokens = [_model_slug(t) for t in _re.findall(r"[A-Za-z0-9]+", wanted)]
            wanted_tokens = [t for t in wanted_tokens if t]
            if not wanted_slug:
                return None
            best = None
            for ep in db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True).all():
                raw_models = []
                try:
                    raw_models = _json.loads(ep.cached_models or "[]") or []
                except Exception:
                    raw_models = []
                # If cache is empty, still allow matching against endpoint name
                # for callers using model@endpoint elsewhere later.
                for mid in raw_models:
                    mid = str(mid)
                    mid_slug = _model_slug(mid)
                    if not mid_slug:
                        continue
                    exact = mid.lower() == wanted.lower()
                    compact_match = wanted_slug in mid_slug or mid_slug in wanted_slug
                    token_match = bool(wanted_tokens) and all(
                        tok in mid_slug for tok in wanted_tokens
                    )
                    if exact or compact_match or token_match:
                        score = 3 if exact else (2 if compact_match else 1)
                        if not best or score > best[0]:
                            best = (score, ep.id, mid)
            if best:
                return {"endpoint_id": best[1], "model": best[2]}
            return None

        def _mask(k, v):
            return "••••• (set in panel)" if _is_secret(k) and v else v

        if action == "list":
            s = load_settings()
            shown = {
                k: _mask(k, v)
                for k, v in s.items()
                if k in DEFAULT_SETTINGS and not isinstance(v, dict)
            }
            return {
                "response": f"{len(shown)} settings (use get/set with a key)",
                "settings": shown,
                "exit_code": 0,
            }

        elif action == "get":
            key = _resolve(args.get("key", ""))
            if not key:
                return {"error": "key is required", "exit_code": 1}
            if key not in DEFAULT_SETTINGS:
                return {
                    "error": f"Unknown setting '{args.get('key')}'. Use action='list' to see them.",
                    "exit_code": 1,
                }
            val = load_settings().get(key, DEFAULT_SETTINGS.get(key))
            return {
                "response": f"{key} = {_mask(key, val)}",
                "value": _mask(key, val),
                "exit_code": 0,
            }

        elif action == "set":
            raw = args.get("key", "")
            value = args.get("value")
            if not raw:
                return {"error": "key is required", "exit_code": 1}
            key = _resolve(raw)
            if key not in DEFAULT_SETTINGS:
                return {
                    "error": f"Unknown setting '{raw}'. Use action='list' to see available settings.",
                    "exit_code": 1,
                }
            if _is_secret(key):
                return {
                    "response": f"'{key}' is a credential/secret — for security I can't set it from chat. Open Settings and set it there.",
                    "exit_code": 0,
                }
            # Structured settings (dicts/lists like keybinds, default_model_fallbacks)
            # have no safe scalar coercion — _coerce would pass a bare string
            # straight through and clobber the structure. Refuse them here; they're
            # edited in their dedicated panels. (reset/delete still restore the
            # default structure, which is safe.)
            if isinstance(DEFAULT_SETTINGS[key], (dict, list)):
                return {
                    "response": f"'{key}' is a structured setting — edit it in its panel, not from chat. (You can reset it to default here.)",
                    "exit_code": 0,
                }
            try:
                value = _coerce(value, DEFAULT_SETTINGS[key])
            except (ValueError, TypeError):
                return {
                    "error": f"'{value}' isn't a valid value for {key} (expected {type(DEFAULT_SETTINGS[key]).__name__}).",
                    "exit_code": 1,
                }
            if key in _ENUMS and str(value).lower() not in _ENUMS[key]:
                return {"error": f"{key} must be one of: {', '.join(_ENUMS[key])}.", "exit_code": 1}
            s = load_settings()
            s[key] = value
            if key in {
                "default_model",
                "research_model",
                "utility_model",
                "vision_model",
                "image_model",
            }:
                resolved = _endpoint_model_from_cache(str(value))
                if resolved:
                    prefix = key[:-6]
                    s[f"{prefix}_endpoint_id"] = resolved["endpoint_id"]
                    s[key] = resolved["model"]
                    value = resolved["model"]
            save_settings(s)
            if key.endswith("_model") and s.get(f"{key[:-6]}_endpoint_id"):
                return {
                    "response": f"Set {key} = {value} (endpoint {s.get(f'{key[:-6]}_endpoint_id')}).",
                    "exit_code": 0,
                }
            return {"response": f"Set {key} = {value}.", "exit_code": 0}

        elif action == "delete" or action == "reset":
            key = _resolve(args.get("key", ""))
            if key not in DEFAULT_SETTINGS:
                return {"error": f"Unknown setting '{args.get('key')}'.", "exit_code": 1}
            if _is_secret(key):
                return {
                    "response": f"'{key}' is a credential — reset it in the panel.",
                    "exit_code": 0,
                }
            s = load_settings()
            s[key] = DEFAULT_SETTINGS[key]
            save_settings(s)
            return {
                "response": f"Reset {key} to default ({DEFAULT_SETTINGS[key]}).",
                "exit_code": 0,
            }

        elif action in ("disable_tool", "enable_tool", "list_tools"):
            # Tool-toggle actions. These edit settings.json:disabled_tools
            # (the global list read on every chat request) rather than
            # prefs.json. Friendly aliases accepted: "shell" -> "bash",
            # "browser" -> "builtin_browser", "documents" -> the document
            # tool set, etc.
            from src.settings import get_setting, load_settings, save_settings

            _ALIASES = {
                "shell": ["bash"],
                "terminal": ["bash"],
                "browser": ["builtin_browser"],
                "documents": [
                    "create_document",
                    "edit_document",
                    "update_document",
                    "suggest_document",
                ],
                "doc": ["create_document", "edit_document", "update_document", "suggest_document"],
                "skills": ["manage_skills"],
                "images": ["generate_image"],
                "image": ["generate_image"],
            }

            if action == "list_tools":
                current = get_setting("disabled_tools", []) or []
                return {
                    "response": (
                        f"Currently disabled: {', '.join(current) if current else '(none)'}.\n"
                        "Common toggles: shell (bash), browser, documents, "
                        "memory, skills, images, tasks, notes, calendar, email."
                    ),
                    "disabled": list(current),
                    "exit_code": 0,
                }

            tool_name = (args.get("tool") or args.get("name") or "").strip().lower()
            if not tool_name:
                return {
                    "error": "tool name required (e.g. 'shell', 'search', 'bash')",
                    "exit_code": 1,
                }
            targets = _ALIASES.get(tool_name, [tool_name])

            settings = load_settings()
            current = list(settings.get("disabled_tools") or [])
            before = set(current)
            if action == "disable_tool":
                for t in targets:
                    if t not in current:
                        current.append(t)
            else:  # enable_tool
                current = [t for t in current if t not in targets]
            after = set(current)
            settings["disabled_tools"] = current
            save_settings(settings)

            verb = "Disabled" if action == "disable_tool" else "Enabled"
            changed = sorted(after.symmetric_difference(before))
            return {
                "response": (
                    f"{verb} {tool_name} ({', '.join(targets)}). "
                    f"Now disabled: {', '.join(current) if current else '(none)'}."
                ),
                "changed": changed,
                "disabled": list(current),
                "exit_code": 0,
            }

        else:
            return {"error": f"Unknown action: {action}", "exit_code": 1}
    except Exception as e:
        logger.error(f"manage_settings error: {e}")
        return {"error": str(e), "exit_code": 1}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Web search / fetch tools (self-hosted SearxNG)
# ---------------------------------------------------------------------------


async def do_web_search(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """Search the public internet through the configured SearxNG instance."""
    del owner
    try:
        args = _parse_tool_args(content) if content.strip() else {}
    except ValueError:
        # Models frequently emit a bare query instead of JSON — that's the
        # single most common call shape, so accept it rather than erroring.
        args = {"query": content.strip()}
    if not isinstance(args, dict):
        args = {"query": str(args)}
    if not args.get("query") and content.strip() and not content.strip().startswith("{"):
        args["query"] = content.strip()

    from src.web_search import search

    return await search(
        query=str(args.get("query") or ""),
        max_results=args.get("max_results") or args.get("num_results") or 0,
        language=str(args.get("language") or ""),
        category=str(args.get("category") or args.get("categories") or ""),
        time_range=str(args.get("time_range") or args.get("recency") or ""),
        page=args.get("page") or 1,
        # Scopes the leak guard to the knowledge retrieved for THIS chat.
        session_id=session_id or "",
    )


async def do_get_weather(content: str, owner: Optional[str] = None) -> Dict:
    """Current conditions and forecast for a place (Open-Meteo)."""
    del owner
    try:
        args = _parse_tool_args(content) if content.strip() else {}
    except ValueError:
        # A bare "Berlin" is the overwhelmingly common call shape for this
        # tool — models reach for the shortest thing that could work. Accept it
        # rather than spending a round trip on a JSON-syntax complaint.
        args = {"location": content.strip()}
    if not isinstance(args, dict):
        args = {"location": str(args)}
    if not args.get("location") and content.strip() and not content.strip().startswith("{"):
        args["location"] = content.strip()

    from src.weather import DEFAULT_DAYS, get_weather

    def _coord(key: str) -> Optional[float]:
        value = args.get(key)
        if value is None or value == "":
            return None
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    return await get_weather(
        location=str(args.get("location") or args.get("place") or args.get("city") or ""),
        latitude=_coord("latitude") if "latitude" in args else _coord("lat"),
        longitude=_coord("longitude") if "longitude" in args else _coord("lon"),
        days=args.get("days") or DEFAULT_DAYS,
        language=str(args.get("language") or "en"),
    )


async def do_get_news(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """Recent articles on a topic, rendered as cards (SearxNG news category)."""
    del owner
    try:
        args = _parse_tool_args(content) if content.strip() else {}
    except ValueError:
        args = {"query": content.strip()}
    if not isinstance(args, dict):
        args = {"query": str(args)}
    if not args.get("query") and content.strip() and not content.strip().startswith("{"):
        args["query"] = content.strip()

    from src.news import DEFAULT_ARTICLES, DEFAULT_TIME_RANGE, get_news

    return await get_news(
        query=str(args.get("query") or args.get("topic") or ""),
        max_results=args.get("max_results") or args.get("num_results") or DEFAULT_ARTICLES,
        language=str(args.get("language") or ""),
        time_range=str(args.get("time_range") or args.get("recency") or DEFAULT_TIME_RANGE),
        # Scopes the leak guard to the knowledge retrieved for THIS chat, same
        # as web_search — a news query goes to public engines too.
        session_id=session_id or "",
    )


async def do_web_fetch(
    content: str, owner: Optional[str] = None, session_id: Optional[str] = None
) -> Dict:
    """Fetch a public web page and return its readable text."""
    del owner
    try:
        args = _parse_tool_args(content) if content.strip() else {}
    except ValueError:
        args = {"url": content.strip()}
    if not isinstance(args, dict):
        args = {"url": str(args)}
    if not args.get("url") and content.strip() and not content.strip().startswith("{"):
        args["url"] = content.strip().split()[0]

    from src.web_search import fetch

    return await fetch(
        url=str(args.get("url") or ""),
        max_chars=args.get("max_chars") or 0,
        session_id=session_id or "",
    )


# ---------------------------------------------------------------------------
# API call tool
# ---------------------------------------------------------------------------


async def do_api_call(content: str) -> Dict:
    """Execute an API call to a registered integration."""
    from src.integrations import execute_api_call, load_integrations

    try:
        args = json.loads(content)
    except json.JSONDecodeError:
        # Try line-based format: integration\nmethod path\nbody
        lines = content.strip().split("\n")
        args = {"integration": lines[0].strip() if lines else ""}
        if len(lines) > 1:
            parts = lines[1].strip().split(" ", 1)
            args["method"] = parts[0] if parts else "GET"
            args["path"] = parts[1] if len(parts) > 1 else "/"
        if len(lines) > 2:
            try:
                args["body"] = json.loads("\n".join(lines[2:]))
            except json.JSONDecodeError:
                pass

    integration_name = args.get("integration", "")
    integrations = load_integrations()
    intg = next(
        (
            i
            for i in integrations
            if i["id"] == integration_name or i["name"].lower() == integration_name.lower()
        ),
        None,
    )
    if not intg:
        available = ", ".join(i["name"] for i in integrations if i.get("enabled", True))
        return {
            "error": f"No integration matching '{integration_name}'. Available: {available or 'none configured'}",
            "exit_code": 1,
        }

    return await execute_api_call(
        intg["id"],
        args.get("method", "GET"),
        args.get("path", "/"),
        params=args.get("params"),
        body=args.get("body"),
        extra_headers=args.get("headers"),
    )


# ── Vaultwarden / Bitwarden CLI tools ──


def _load_vault_config() -> Dict:
    """Load Vaultwarden config from data/vault.json."""
    from pathlib import Path

    p = Path("data/vault.json")
    if p.exists():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


async def _run_bw(
    args: list, session: Optional[str] = None, input_text: Optional[str] = None
) -> tuple:
    """Run a bw CLI command with optional session + stdin. Returns (stdout, stderr, returncode)."""
    import asyncio

    env = {}
    import os as _os

    env.update(_os.environ)
    if session:
        env["BW_SESSION"] = session

    proc = await asyncio.create_subprocess_exec(
        "bw",
        *args,
        stdin=asyncio.subprocess.PIPE if input_text else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )
    stdout, stderr = await proc.communicate(input=input_text.encode() if input_text else None)
    return (
        stdout.decode(errors="replace").strip(),
        stderr.decode(errors="replace").strip(),
        proc.returncode,
    )


async def do_vault_search(content: str, owner: Optional[str] = None) -> Dict:
    """Search the vault by keyword. Returns matching item names + URLs, NO passwords."""
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}
    query = args.get("query", "").strip()
    if not query:
        return {"error": "query is required", "exit_code": 1}

    cfg = _load_vault_config()
    session = cfg.get("session")
    if not session:
        return {
            "error": "Vault is locked. Run vault_unlock or provide session key in settings.",
            "exit_code": 1,
        }

    stdout, stderr, rc = await _run_bw(["list", "items", "--search", query], session=session)
    if rc != 0:
        return {"error": f"bw failed: {stderr[:300]}", "exit_code": 1}

    try:
        items = json.loads(stdout)
    except json.JSONDecodeError:
        return {"error": "Failed to parse bw output", "exit_code": 1}

    if not items:
        return {"output": f"No vault items match '{query}'.", "exit_code": 0}

    lines = [f"Found {len(items)} item(s) matching '{query}':"]
    for it in items[:20]:
        item_id = it.get("id", "?")
        name = it.get("name", "?")
        login = it.get("login") or {}
        username = login.get("username", "")
        uris = login.get("uris") or []
        url = uris[0].get("uri", "") if uris else ""
        parts = [f"[{item_id[:8]}] {name}"]
        if username:
            parts.append(f"user: {username}")
        if url:
            parts.append(f"url: {url}")
        lines.append("- " + " · ".join(parts))
    lines.append("\nUse vault_get(item_id, reason) to retrieve the password.")
    return {"output": "\n".join(lines), "exit_code": 0}


async def do_vault_get(content: str, owner: Optional[str] = None) -> Dict:
    """Retrieve a full vault entry (including password) by item ID. Logs access to assistant chat."""
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}
    item_id = args.get("item_id", "").strip()
    reason = args.get("reason", "").strip()
    if not item_id:
        return {"error": "item_id is required", "exit_code": 1}
    if not reason:
        return {"error": "reason is required — explain WHY you need this password", "exit_code": 1}

    cfg = _load_vault_config()
    session = cfg.get("session")
    if not session:
        return {"error": "Vault is locked. Unlock first.", "exit_code": 1}

    stdout, stderr, rc = await _run_bw(["get", "item", item_id], session=session)
    if rc != 0:
        return {"error": f"bw failed: {stderr[:300]}", "exit_code": 1}

    try:
        item = json.loads(stdout)
    except json.JSONDecodeError:
        return {"error": "Failed to parse bw output", "exit_code": 1}

    login = item.get("login") or {}
    name = item.get("name", "?")

    # Audit log to assistant chat
    try:
        from src.assistant_log import log_to_assistant

        if owner:
            log_to_assistant(
                owner,
                f"Retrieved password for **{name}** — reason: {reason}",
                category="Vault",
            )
    except Exception:
        pass

    output = [
        f"Vault item: {name}",
        f"Username: {login.get('username', '(none)')}",
        f"Password: {login.get('password', '(none)')}",
    ]
    if login.get("totp"):
        output.append(f"TOTP secret: {login['totp']}")
    uris = login.get("uris") or []
    if uris:
        output.append("URLs: " + ", ".join(u.get("uri", "") for u in uris))
    if item.get("notes"):
        output.append(f"Notes: {item['notes']}")

    return {"output": "\n".join(output), "exit_code": 0}


async def do_vault_unlock(content: str, owner: Optional[str] = None) -> Dict:
    """Unlock the vault using a master password. Stores the resulting session key."""
    try:
        args = _parse_tool_args(content)
    except ValueError:
        return {"error": "Invalid JSON arguments", "exit_code": 1}
    master_password = args.get("master_password", "")
    if not master_password:
        return {"error": "master_password is required", "exit_code": 1}

    # Do not pass the master password as an argv element. Local process lists
    # can expose argv to other users; stdin keeps the secret out of `ps`.
    stdout, stderr, rc = await _run_bw(["unlock", "--raw"], input_text=master_password + "\n")
    if rc != 0:
        return {"error": f"Unlock failed: {stderr[:300]}", "exit_code": 1}

    session = stdout.strip()
    if not session:
        return {"error": "bw returned empty session", "exit_code": 1}

    # Save session to vault.json
    from pathlib import Path

    p = Path("data/vault.json")
    cfg = {}
    if p.exists():
        try:
            cfg = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            pass
    cfg["session"] = session
    from datetime import datetime as _dt

    cfg["unlocked_at"] = _dt.utcnow().isoformat()
    p.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    try:
        import os as _os

        _os.chmod(str(p), 0o600)
    except Exception:
        pass

    return {"output": "Vault unlocked. Session saved.", "exit_code": 0}
