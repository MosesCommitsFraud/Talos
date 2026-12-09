"""Model test catalog (src/modeltest/catalog.py, routes/modeltest_routes.py):
setup text, workbook import and export, the admin routes."""

import io

import openpyxl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from routes import modeltest_routes
from src.modeltest import catalog
from src.modeltest import config as mt_config
from src.modeltest.db import create_tables

# ── Setup text ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "text,category,flags",
    [
        ("Web an, Deep Research an", "ALG", {"web", "deep_research"}),
        ("alles aus", "ALG", set()),
        ("alles an", "ALG", {"rag", "db", "web"}),
        ("Wissen", "RAG", {"rag"}),
        ("DB an; Connector AutoTS an", "MCP", {"db"}),
        ("", "SQL", {"db"}),
        ("\xa0", "RAG", {"rag"}),
        ("Web aus, DB an", "ALG", {"db"}),
    ],
)
def test_setup_text_sets_the_named_switches(text, category, flags):
    got, _, _ = catalog.parse_setup(text, category)
    assert {k for k, v in got.items() if v} == flags


def test_setup_keeps_attachment_and_notes():
    flags, files, notes = catalog.parse_setup(
        "Anhang: .smoke/sales.csv aus dem Talos-Repo; Connector AutoTS an", "MCP"
    )
    assert files == [".smoke/sales.csv"]
    assert notes == ["Connector AutoTS an"]
    assert not any(flags.values())


def test_setup_text_round_trips():
    flags = {"rag": False, "db": True, "web": True, "deep_research": False}
    text = catalog.setup_text(flags, [{"name": "sales.csv"}], "Connector AutoTS an")
    again, files, notes = catalog.parse_setup(text, "ALG")
    assert again == flags and files == ["sales.csv"] and notes == ["Connector AutoTS an"]


# ── Workbook ────────────────────────────────────────────────────────────────


def _workbook() -> bytes:
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    alg = wb.create_sheet("Fragen Allgemein")
    alg.append(["Beschreibung"])
    alg.append([t for t, _ in catalog.BASE_COLUMNS])
    alg.append(["vorgegeben"])
    alg.append(
        ["ALG-01", "klein", "Fakt", "Was ist X?", "alles aus", "", "keine", "Kurz", "prüfbar", "M"]
    )
    alg.append(
        [
            "ALG-09",
            "mittel",
            "Analyse",
            "Analysiere die Datei",
            "Anhang: .smoke/sales.csv aus dem Talos-Repo",
            "Welches Produkt wächst stärker? | Und warum?",
            "python",
            "=Summe 19.800",
            "prüfbar",
            "",
        ]
    )
    alg.append(["ALG-02", "", "", "", "Web an"])  # no prompt: skipped
    sql = wb.create_sheet("Fragen SQL")
    sql.append(["SQL-Fragen"])
    sql.append([t for t, _ in catalog.BASE_COLUMNS] + ["Referenz-SQL", "Toleranz"])
    sql.append(["vorgegeben"])
    sql.append(
        [
            "SQL-01",
            "klein",
            "",
            "Liste alle Kunden",
            "\xa0",
            "\xa0",
            "",
            "",
            "",
            "",
            "SELECT 1",
            "0",
        ]
    )
    wb.create_sheet("Ergebnisse").append(["nicht lesen"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


@pytest.fixture
def store(monkeypatch, tmp_path):
    monkeypatch.setattr(catalog, "ATTACHMENT_DIR", str(tmp_path / "att"))
    return tmp_path


def test_import_reads_question_sheets(store):
    questions, warnings = catalog.import_workbook(_workbook())
    by_id = {q["id"]: q for q in questions}
    assert list(by_id) == ["ALG-01", "ALG-09", "SQL-01"]
    assert warnings == []
    assert by_id["ALG-09"]["follow_ups"] == ["Welches Produkt wächst stärker?", "Und warum?"]
    assert by_id["ALG-09"]["attachments"][0]["name"] == "sales.csv"
    assert by_id["SQL-01"]["flags"]["db"] is True
    assert by_id["SQL-01"]["extra"] == {"Referenz-SQL": "SELECT 1", "Toleranz": "0"}
    assert by_id["SQL-01"]["follow_ups"] == []


def test_missing_attachment_is_a_warning(store, monkeypatch):
    monkeypatch.setattr(catalog, "resolve_repo_attachment", lambda path: None)
    questions, warnings = catalog.import_workbook(_workbook())
    assert any("ALG-09" in w and "sales.csv" in w for w in warnings)
    assert {q["id"] for q in questions} == {"ALG-01", "ALG-09", "SQL-01"}


def test_export_imports_again_unchanged(store):
    questions, _ = catalog.import_workbook(_workbook())
    again, _ = catalog.import_workbook(catalog.export_workbook(questions))
    strip = lambda qs: [{k: v for k, v in q.items() if k != "attachments"} for q in qs]  # noqa: E731
    assert strip(again) == strip(questions)
    wb = openpyxl.load_workbook(io.BytesIO(catalog.export_workbook(questions)))
    cell = wb["Fragen Allgemein"]["H5"]
    assert cell.value == "=Summe 19.800" and cell.data_type == "s"


def test_an_older_workbook_with_former_sheet_and_column_names_imports(store):
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    mcp = wb.create_sheet("Fragen MCP-MAF")
    mcp.append(["MCP"])
    mcp.append([t for t, _ in catalog.BASE_COLUMNS] + ["Ablauf in MACS / MAF"])
    mcp.append(["vorgegeben"])
    mcp.append(["MCP-01", "", "", "Frag Talos", "", "", "", "", "", "", "Agent ruft rag_search"])
    buf = io.BytesIO()
    wb.save(buf)

    questions, warnings = catalog.import_workbook(buf.getvalue())
    assert warnings == []
    assert questions[0]["category"] == "MCP"
    assert questions[0]["extra"] == {"Ablauf im aufrufenden Agenten": "Agent ruft rag_search"}

    # A question stored before the rename exports into the renamed column.
    stored = {**questions[0], "extra": {"Ablauf in MACS / MAF": "alt"}}
    sheet = openpyxl.load_workbook(io.BytesIO(catalog.export_workbook([stored])))["Fragen MCP"]
    headers = [c.value for c in sheet[2]]
    assert "Ablauf in MACS / MAF" not in headers
    col = headers.index("Ablauf im aufrufenden Agenten") + 1
    assert sheet.cell(4, col).value == "alt"


def test_repo_attachment_cannot_leave_the_repo(store):
    assert catalog.resolve_repo_attachment("../../etc/passwd") is None


# ── Routes ──────────────────────────────────────────────────────────────────


@pytest.fixture
def client(monkeypatch, store):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    create_tables(engine)
    monkeypatch.setattr(modeltest_routes, "SessionLocal", sessionmaker(bind=engine))
    monkeypatch.setattr(modeltest_routes.runner, "SessionLocal", sessionmaker(bind=engine))
    monkeypatch.setattr(mt_config, "CONFIG_PATH", str(store / "config.json"))
    app = FastAPI()
    role = {"user": "internal-tool"}

    @app.middleware("http")
    async def as_user(request, call_next):
        request.state.current_user = role["user"]
        return await call_next(request)

    app.include_router(modeltest_routes.setup_modeltest_routes())
    c = TestClient(app)
    c.role = role
    return c


def test_crud(client):
    q = {"id": "ALG-01", "prompt": "Frage?", "follow_ups": "Noch eine? | Und?", "flags": {"web": 1}}
    assert client.post("/api/admin/model-tests/catalog", json=q).status_code == 200
    assert client.post("/api/admin/model-tests/catalog", json=q).status_code == 409
    rows = client.get("/api/admin/model-tests/catalog").json()["questions"]
    assert rows[0]["follow_ups"] == ["Noch eine?", "Und?"] and rows[0]["flags"]["web"] is True
    r = client.put("/api/admin/model-tests/catalog/ALG-01", json={**q, "id": "ALG-02"})
    assert r.json()["id"] == "ALG-02"
    assert client.delete("/api/admin/model-tests/catalog/ALG-01").status_code == 404
    assert client.delete("/api/admin/model-tests/catalog/ALG-02").status_code == 200
    assert (
        client.post("/api/admin/model-tests/catalog", json={"id": "x y", "prompt": "?"}).status_code
        == 400
    )


def test_import_route_and_attachment(client):
    files = {"file": ("mappe.xlsx", _workbook())}
    r = client.post("/api/admin/model-tests/catalog/import", files=files)
    assert r.json()["created"] == 3
    r = client.post("/api/admin/model-tests/catalog/import", files=files)
    assert (r.json()["created"], r.json()["updated"]) == (0, 3)
    r = client.post(
        "/api/admin/model-tests/catalog/ALG-01/attachments", files={"file": ("a b.csv", b"x,y\n")}
    )
    assert r.json()["attachments"] == [{"name": "a_b.csv"}]
    export = client.get("/api/admin/model-tests/catalog/export")
    assert export.headers["content-type"].startswith("application/vnd.openxmlformats")
    bad = client.post("/api/admin/model-tests/catalog/import", files={"file": ("x.xlsx", b"no")})
    assert bad.status_code == 400


def test_config_is_clamped(client):
    r = client.put("/api/admin/model-tests/config", json={"turn_timeout_min": 99999, "bogus": 1})
    assert r.json()["values"]["turn_timeout_min"] == 600
    assert "bogus" not in r.json()["values"]
    assert (
        client.put("/api/admin/model-tests/config", json={"grader_model": "gpt"}).status_code == 400
    )


def test_non_admin_is_refused(client, monkeypatch):
    monkeypatch.setenv("AUTH_ENABLED", "true")
    client.role["user"] = "anna"
    assert client.get("/api/admin/model-tests/catalog").status_code == 403


def test_run_routes(client, monkeypatch):
    started = []
    monkeypatch.setattr(modeltest_routes.runner, "start", started.append)
    monkeypatch.setattr(modeltest_routes.runner, "active_run", lambda: None)
    client.post("/api/admin/model-tests/catalog", json={"id": "ALG-01", "prompt": "?"})
    assert client.post("/api/admin/model-tests/runs", json={"label": "K9"}).status_code == 400
    r = client.post(
        "/api/admin/model-tests/runs",
        json={"label": "K9", "endpoint_id": "ep", "model": "m", "options": {"runs": 2}},
    )
    run_id = r.json()["id"]
    assert started == [run_id]
    listed = client.get("/api/admin/model-tests/runs").json()["runs"]
    assert listed[0]["progress"] == {"total": 2, "asked": 0, "graded": 0, "failed": 0, "skipped": 0}
    detail = client.get(f"/api/admin/model-tests/runs/{run_id}").json()
    assert [(x["question_id"], x["run_no"]) for x in detail["results"]] == [
        ("ALG-01", 1),
        ("ALG-01", 2),
    ]
    rid = detail["results"][0]["id"]
    one = client.get(f"/api/admin/model-tests/runs/{run_id}/results/{rid}").json()
    assert one["question"]["id"] == "ALG-01" and one["turns"] == []
    assert client.post(f"/api/admin/model-tests/runs/{run_id}/resume").status_code == 409
    xlsx = client.get(f"/api/admin/model-tests/runs/{run_id}/export")
    assert "spreadsheetml" in xlsx.headers["content-type"]
    assert "Modelltest_K9_m_" in xlsx.headers["content-disposition"]
    csv = client.get(f"/api/admin/model-tests/runs/{run_id}/export?format=csv")
    assert csv.text.lstrip("﻿").startswith("Datum;Tester")
    compared = client.get(f"/api/admin/model-tests/compare?ids={run_id},nope").json()["runs"]
    assert [c["id"] for c in compared] == [run_id] and "by_category" in compared[0]["stats"]
    assert client.delete(f"/api/admin/model-tests/runs/{run_id}").status_code == 200
    assert client.get(f"/api/admin/model-tests/runs/{run_id}").status_code == 404
