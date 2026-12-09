import asyncio
import json
import types
from decimal import Decimal

import httpx
import pytest

from sandbox import sql_sandbox, sql_worker
from src import mcp_public, mcp_sql


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("TALOS_SQL_SANDBOX_URL", "http://sql-sandbox:7800")
    monkeypatch.setenv("TALOS_SQL_SANDBOX_KEY", "test-secret")
    monkeypatch.setenv("TALOS_SQL_ALLOWED_HOSTS", "db.example")
    return {
        "talos-sql-host": "db.example",
        "talos-sql-database": "db",
        "talos-sql-user": "reader",
        "talos-sql-password": "secret+';",
    }


def test_scope_and_credentials_not_in_schema():
    from routes.api_token_routes import ALLOWED_SCOPES, TOKEN_PROFILES

    assert "sql:read" in ALLOWED_SCOPES
    assert TOKEN_PROFILES["mcp_sql"] == ["sql:read"]
    assert "sql_query" not in {t["name"] for t in mcp_public.list_tools({"web:read"})}
    (tool,) = mcp_public.list_tools({"sql:read"})
    assert set(tool["inputSchema"]["properties"]) == {"query", "max_rows"}
    text, failed = mcp_public.call_tool("sql_query", {"query": "SELECT 1"}, granted_scopes=[])
    assert failed and "sql:read" in text


@pytest.mark.parametrize(
    "query",
    [
        "SELECT 1",
        "SELECT TOP 5 name FROM dbo.customers",
        "WITH c AS (SELECT 1 AS n) SELECT n FROM c",
        "SELECT COUNT(*) FROM dbo.customers",
        "SELECT '; DROP TABLE t' AS literal",
        "SELECT 1 UNION ALL SELECT 2",
    ],
)
def test_read_queries(query):
    sql_worker.validate_query(query)


@pytest.mark.parametrize(
    "query",
    [
        "DELETE FROM t",
        "SELECT * INTO copy FROM t",
        "SELECT 1; DROP TABLE t",
        "WITH c AS (SELECT 1 AS n) DELETE FROM t",
        "EXEC xp_cmdshell 'whoami'",
        "SELECT * FROM OPENROWSET('SQLNCLI', 'host', 'SELECT 1')",
        "SELECT dbo.side_effect()",
        "",
        "SELECT 1; EXEC p",
        "SELECT NEXT VALUE FOR dbo.sequence_name",
    ],
)
def test_reject_unsafe_queries(query):
    with pytest.raises(Exception):
        sql_worker.validate_query(query)


def test_header_mapping_and_secret_safe_failure(configured, monkeypatch):
    monkeypatch.setenv("TALOS_MCP_SQL_HEADER_PASSWORD", "Client-Password")
    configured["Client-Password"] = configured.pop("talos-sql-password")
    captured = []

    def handle(request):
        captured.append(json.loads(request.content))
        assert request.headers["X-Talos-Sandbox-Key"] == "test-secret"
        raise RuntimeError(configured["Client-Password"])

    client = httpx.AsyncClient
    monkeypatch.setattr(
        mcp_sql.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(handle), **kw),
    )
    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 1"}, configured))
    assert failed and configured["Client-Password"] not in text
    assert captured[0]["password"] == configured["Client-Password"]
    assert captured[0]["host"] == "db.example"
    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 1"}, {}))
    assert failed and len(captured) == 1  # no credential reuse


def test_tool_tells_the_model_it_is_sql_server():
    (tool,) = mcp_public.list_tools({"sql:read"})
    assert "Microsoft SQL Server" in tool["description"]
    assert "SELECT TOP n" in tool["description"]
    assert "T-SQL" in tool["inputSchema"]["properties"]["query"]["description"]


def test_trailing_limit_becomes_top_and_failures_name_the_dialect(configured, monkeypatch):
    captured = []

    def handle(request):
        captured.append(json.loads(request.content))
        if len(captured) == 1:
            return httpx.Response(200, json={"columns": ["n"], "rows": [[1]], "row_count": 1})
        return httpx.Response(200, json={"error": "invalid_query"})

    client = httpx.AsyncClient
    monkeypatch.setattr(
        mcp_sql.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(handle), **kw),
    )
    text, failed = asyncio.run(
        mcp_sql.query_sql({"query": "SELECT name FROM dbo.customers LIMIT 5"}, configured)
    )
    assert not failed
    assert captured[0]["query"] == "SELECT TOP 5 name FROM dbo.customers"
    assert "TOP 5" in json.loads(text)["note"]

    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT NOW()"}, configured))
    assert failed and "T-SQL" in text and "SELECT TOP n" in text


def test_route_propagates_request_headers(configured, monkeypatch):
    from routes.mcp_public_routes import _handle_message

    async def fake_query(args, headers):
        assert headers["talos-sql-password"] == configured["talos-sql-password"]
        return '{"columns":["n"],"rows":[[1]]}', False

    monkeypatch.setattr(mcp_sql, "query_sql", fake_query)
    request = types.SimpleNamespace(
        headers=configured,
        state=types.SimpleNamespace(
            api_token=True,
            api_token_scopes=["sql:read"],
            api_token_owner="reader",
            api_token_id="sql-test",
        ),
    )
    response = asyncio.run(
        _handle_message(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "sql_query", "arguments": {"query": "SELECT 1"}},
            },
            request,
            None,
        )
    )
    assert response["result"]["isError"] is False


def test_sandbox_auth_host_and_malformed_body(configured):
    async def run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=sql_sandbox.app), base_url="http://test"
        ) as client:
            payload = {
                "host": "other",
                "database": "db",
                "user": "u",
                "password": "secret",
                "query": "SELECT 1",
                "max_rows": 10,
            }
            response = await client.post("/query", json=payload)
            assert response.status_code == 401
            response = await client.post(
                "/query", json=payload, headers={"X-Talos-Sandbox-Key": "test-secret"}
            )
            assert response.json() == {"error": "host_denied"}
            payload["host"] = "db.example;port=123"
            response = await client.post(
                "/query", json=payload, headers={"X-Talos-Sandbox-Key": "test-secret"}
            )
            assert response.status_code == 400 and "secret" not in response.text

    asyncio.run(run())


def test_worker_results_rollback_and_limits(monkeypatch):
    calls = []

    class Connection:
        description = [("value",)]

        def cursor(self):
            return self

        def execute(self, query):
            calls.append(query)

        def fetchone(self):
            return (Decimal("1.25"),)

        def rollback(self):
            calls.append("rollback")

        def close(self):
            calls.append("close")

    monkeypatch.setitem(
        __import__("sys").modules,
        "pymssql",
        types.SimpleNamespace(connect=lambda **kw: Connection()),
    )
    result = sql_worker.execute(
        {
            "host": "db",
            "database": "db",
            "user": "u",
            "password": "p",
            "port": 1433,
            "query": "SELECT 1",
            "max_rows": 2,
        }
    )
    assert result == {
        "columns": ["value"],
        "rows": [["1.25"], ["1.25"]],
        "row_count": 2,
        "truncated": True,
    }
    assert calls[-2:] == ["rollback", "close"]


def test_sandbox_worker_stdin_and_timeout_cleanup(configured, monkeypatch):
    captured = []

    class Process:
        returncode = None
        killed = False

        async def communicate(self, data):
            captured.append(json.loads(data))
            raise asyncio.TimeoutError()

        def kill(self):
            self.killed = True

        async def wait(self):
            self.returncode = -9

    process = Process()

    async def spawn(*args, **kwargs):
        assert "secret" not in str(args)
        assert "TALOS_SQL_SANDBOX_KEY" not in kwargs["env"]
        return process

    monkeypatch.setattr(sql_sandbox.asyncio, "create_subprocess_exec", spawn)

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=sql_sandbox.app), base_url="http://test"
        ) as client:
            response = await client.post(
                "/query",
                json={
                    "host": "db.example",
                    "database": "db",
                    "user": "u",
                    "password": "secret",
                    "query": "SELECT 1",
                    "max_rows": 10,
                },
                headers={"X-Talos-Sandbox-Key": "test-secret"},
            )
            assert response.json() == {"error": "timeout"}

    asyncio.run(run())
    assert process.killed and process.returncode == -9
    assert captured[0]["password"] == "secret"


def test_a_missing_header_is_reported_as_a_missing_header(configured):
    """Reading the credentials before looking up the sandbox is what makes this
    message possible. The other order blamed the deployment for a client's
    forgotten header, which cost a real debugging session."""
    headers = {**configured}
    headers.pop("talos-sql-host")
    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 1"}, headers))
    assert failed and "talos-sql-host" in text

    # A host smuggling a port or a connection-string fragment never reaches the
    # sandbox; it is refused here with something the caller can act on.
    text, failed = asyncio.run(
        mcp_sql.query_sql(
            {"query": "SELECT 1"}, {**configured, "talos-sql-host": "db.example:1433;trusted=yes"}
        )
    )
    assert failed and "bare hostname" in text


def test_without_the_sandbox_there_is_no_second_path_to_the_database(monkeypatch, configured):
    """The isolation is the point of this tool: an undeployed sandbox means no
    SQL at all, never a quieter in-process route to the same database."""
    monkeypatch.delenv("TALOS_SQL_SANDBOX_URL", raising=False)
    monkeypatch.delenv("TALOS_SQL_SANDBOX_KEY", raising=False)
    monkeypatch.setattr(mcp_sql.httpx, "AsyncClient", lambda **kw: pytest.fail("must not connect"))

    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 1"}, configured))
    assert failed and "not deployed" in text


@pytest.mark.parametrize(
    "configured_hosts,host,expected",
    [
        ("", "anything.example", True),  # unset: the caller names the host
        ("*", "anything.example", True),
        ("db.example", "db.example", True),
        ("db.example", "other.example", False),
        ("*.corp.local", "laptop7.corp.local", True),
        ("*.corp.local", "corp.local", False),  # the suffix needs a label in front
        ("*.corp.local", "evil-corp.local", False),
        ("a.example, *.b.example", "x.b.example", True),
        ("DB.Example", "db.example", True),  # case-insensitive both ways
    ],
)
def test_host_allow_list_rules(monkeypatch, configured_hosts, host, expected):
    """Unset means no list is configured, so a client that knows its database's
    credentials may name its host — an operator who cannot enumerate the hosts
    in advance would otherwise have to write `*` anyway."""
    monkeypatch.setenv("TALOS_SQL_ALLOWED_HOSTS", configured_hosts)
    assert sql_sandbox.host_allowed(host) is expected


@pytest.mark.parametrize(
    "search,host,expected",
    [
        ("", "sqldev", []),  # unset: nothing is completed
        ("corp.example", "sqldev", ["sqldev.corp.example"]),
        ("corp.example", "sqldev.corp.example", []),  # a full name is taken as written
        ("corp.example", "192.168.10.16", []),
        ("a.example, b.example", "sqldev", ["sqldev.a.example", "sqldev.b.example"]),
        (".Corp.Example. bad_domain;x", "sqldev", ["sqldev.corp.example"]),
    ],
)
def test_search_domains_complete_only_short_names(monkeypatch, search, host, expected):
    monkeypatch.setenv("TALOS_SQL_DNS_SEARCH", search)
    assert sql_sandbox.search_candidates(host) == expected


def test_search_domains_sent_with_the_request_come_first(monkeypatch):
    """The admin's setting travels with the call and is tried before the
    container's own variable; anything unusable in it is skipped."""
    monkeypatch.setenv("TALOS_SQL_DNS_SEARCH", "env.example, ui.example")
    assert sql_sandbox.search_candidates("sqldev", ["ui.example", 7, "bad domain", ""]) == [
        "sqldev.ui.example",
        "sqldev.env.example",
    ]


@pytest.mark.parametrize(
    "setting,sent",
    [
        ("", None),  # unset: the request looks as it always did
        ("corp.example", ["corp.example"]),
        ("a.example, b.example", ["a.example", "b.example"]),
    ],
)
def test_the_search_domain_setting_reaches_the_sandbox(configured, monkeypatch, setting, sent):
    monkeypatch.setattr(
        "src.settings.get_setting",
        lambda key, default=None: setting if key == "mcp_sql_dns_search" else default,
    )
    bodies = []

    def handle(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"columns": [], "rows": [], "row_count": 0})

    client = httpx.AsyncClient
    monkeypatch.setattr(
        mcp_sql.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(handle), **kw),
    )
    text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 1"}, configured))

    assert not failed
    assert bodies[0].get("dns_search") == sent


@pytest.mark.parametrize(
    "known,connected_to",
    [
        ({"sqldev.corp.example"}, "sqldev.corp.example"),
        (set(), "sqldev"),  # no domain knows it: tried as written, as before
    ],
)
@pytest.mark.parametrize("source", ["container variable", "request"])
def test_a_short_host_name_reaches_the_worker_completed(monkeypatch, known, connected_to, source):
    """A server with a fixed address often has no DNS search list, and Docker
    hands the container the host's. `sqldev` then resolves on every desktop in
    the domain and not in the sandbox, which the driver reports as an
    unreachable server."""
    monkeypatch.setenv("TALOS_SQL_SANDBOX_KEY", "test-secret")
    monkeypatch.setenv("TALOS_SQL_DNS_SEARCH", "corp.example" if source != "request" else "")
    sent = {"dns_search": ["corp.example"]} if source == "request" else {}
    # The list names the full host; the caller's short name must still pass.
    monkeypatch.setenv("TALOS_SQL_ALLOWED_HOSTS", "*.corp.example, sqldev")
    asked, captured = [], []

    async def getaddrinfo(self, host, port, **kwargs):
        asked.append(host)
        if host not in known:
            raise OSError("Name or service not known")
        return [(2, 1, 6, "", ("192.0.2.16", 0))]

    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", getaddrinfo)

    class Process:
        returncode = 0

        async def communicate(self, data):
            captured.append(json.loads(data))
            return b'{"columns": [], "rows": [], "row_count": 0, "truncated": false}', b""

    async def spawn(*args, **kwargs):
        return Process()

    monkeypatch.setattr(sql_sandbox.asyncio, "create_subprocess_exec", spawn)

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=sql_sandbox.app), base_url="http://test"
        ) as client:
            response = await client.post(
                "/query",
                json={
                    "host": "sqldev",
                    "database": "db",
                    "user": "u",
                    "password": "secret",
                    "query": "SELECT 1",
                    "max_rows": 10,
                    **sent,
                },
                headers={"X-Talos-Sandbox-Key": "test-secret"},
            )
            assert response.json()["row_count"] == 0

    asyncio.run(run())
    assert asked == ["sqldev.corp.example"]
    assert captured[0]["host"] == connected_to
    assert "dns_search" not in captured[0]


def test_a_failure_is_diagnosable_from_the_logs_without_leaking_the_password(monkeypatch, capsys):
    """The caller only ever gets a fixed error code, which is too coarse to debug
    with — "query_failed" covers a wrong password, an unreachable host and a typo
    in a column name alike. The driver's reason must therefore reach the operator's
    log, and the password must not."""

    def connect(**kwargs):
        raise RuntimeError(
            f"login failed for user {kwargs['user']} with password {kwargs['password']}"
        )

    monkeypatch.setitem(
        __import__("sys").modules, "pymssql", types.SimpleNamespace(connect=connect)
    )
    payload = {
        "host": "db.example",
        "database": "db",
        "user": "reader",
        "password": "hunter2",
        "query": "SELECT 1",
        "max_rows": 10,
        "port": 1433,
    }

    assert sql_worker.execute(payload) == {"error": "query_failed"}

    diagnosis = capsys.readouterr().err
    assert "query_failed" in diagnosis and "RuntimeError" in diagnosis
    assert "db.example" in diagnosis and "reader" in diagnosis
    assert "hunter2" not in diagnosis


def test_talos_logs_the_error_code_with_the_connection_it_was_for(configured, monkeypatch, caplog):
    def handle(request):
        return httpx.Response(200, json={"error": "query_failed"})

    client = httpx.AsyncClient
    monkeypatch.setattr(
        mcp_sql.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(handle), **kw),
    )
    with caplog.at_level("WARNING", logger=mcp_sql.logger.name):
        text, failed = asyncio.run(mcp_sql.query_sql({"query": "SELECT 42"}, configured))

    assert failed
    logged = caplog.text
    assert "query_failed" in logged and "db.example" in logged and "SELECT 42" in logged
    assert configured["talos-sql-password"] not in logged


@pytest.mark.parametrize(
    "host", ["localhost", "LOCALHOST", "db.localhost", "127.0.0.1", "127.1.2.3"]
)
def test_a_loopback_host_is_refused_with_an_explanation(configured, monkeypatch, host):
    """The connection is opened inside the sandbox on the Talos server, so
    `localhost` is that container — never the client's machine. A real client
    client sent exactly this and only got back a refused connection."""
    monkeypatch.setattr(
        mcp_sql.httpx, "AsyncClient", lambda **kw: pytest.fail("must not reach the sandbox")
    )
    text, failed = asyncio.run(
        mcp_sql.query_sql({"query": "SELECT 1"}, {**configured, "talos-sql-host": host})
    )
    assert failed and "Talos server itself" in text


@pytest.mark.parametrize("host", ["db.example", "127.example", "localhost-db", "10.0.0.5"])
def test_names_that_only_look_like_loopback_pass(host):
    assert not mcp_sql._is_loopback(host)
