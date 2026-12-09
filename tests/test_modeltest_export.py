"""Model test export (src/modeltest/export.py): the workbook keeps the test
workbook's columns, text stays text, CSV is for a German Excel."""

import io
from datetime import datetime

import openpyxl
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.modeltest import export
from src.modeltest.db import ModelTestQuestion, ModelTestResult, ModelTestRun, create_tables


@pytest.fixture
def db():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    create_tables(engine)
    local = sessionmaker(bind=engine)
    with local() as s:
        s.add(
            ModelTestQuestion(
                id="SKL-05",
                category="SKL",
                prompt="Formel?",
                follow_ups=[],
                flags={},
                attachments=[],
                extra={},
            )
        )
        s.add(
            ModelTestRun(
                id="r1",
                label="K7",
                endpoint_id="e",
                model="qwen/x",
                runs=1,
                question_ids=["SKL-05"],
                options={"runs": 1},
                status="done",
                started_by="erika",
                started_at=datetime(2026, 12, 4, 9),
                assessment="## Kurzfazit\n=Gut",
                setup_snapshot={"max_rounds": 0, "skills": {"pdf": False}},
                grader_model="opus",
            )
        )
        s.flush()
        s.add(
            ModelTestResult(
                run_id="r1",
                question_id="SKL-05",
                run_no=1,
                status="graded",
                session_id="chat1",
                started_at=datetime(2026, 12, 4, 9, 5),
                turns=[{"user": "Formel?", "answer": "=(B2-C2)/C2", "stop_reason": None}],
                metrics={
                    "TTFT [s]": 0.2,
                    "Antwortzeit [s]": 2.15,
                    "Tokens/s": 86.5,
                    "tps_source": "computed",
                    "Runden": 1,
                },
                grade={
                    "loop": "nein",
                    "solved": "ja",
                    "score": 5,
                    "note": "=(B2-C2)/C2 korrekt. 2 s.",
                    "hallucination": "nein",
                },
                grade_reason="Stimmt.",
                notes=["Memory neu: #1 X"],
            )
        )
        s.commit()
    return local


def test_workbook_keeps_the_test_workbook_columns(db):
    with db() as s:
        data = export.workbook(s, "r1")
    wb = openpyxl.load_workbook(io.BytesIO(data))
    ws = wb["Ergebnisse"]
    assert (
        ws["A1"].value == "Datum"
        and ws["D1"].value == "Frage-ID"
        and ws["I1"].value == "Antwortzeit [s]"
    )
    assert ws["U1"].value == "Schleife" and ws["W1"].value == "Aufgabe gelöst"
    assert ws["AF1"].value == "Modell externer Agent" and ws["AH1"].value == "Notizen"
    assert ws["C2"].value == "K7" and ws["E2"].value == "SKL" and ws["I2"].value == 2.15
    assert ws["W2"].value == "ja" and ws["AG2"].value == 5 and ws["AI2"].value == 1.0
    assert ws["AH2"].value.startswith("=(") and ws["AH2"].data_type == "s"
    assert "Memory neu" in ws["AK2"].value
    assert wb["Antworten"]["E2"].data_type == "s"
    zs = [row[0].value for row in wb["Zusammenfassung"].iter_rows()]
    assert "SKL" in zs and "Gesamt" in zs and "=Gut" in zs


def test_csv_for_german_excel(db):
    with db() as s:
        text = export.csv_text(s, "r1")
    header, row = text.splitlines()[:2]
    assert header.startswith("Datum;Tester;Konfig-ID;Frage-ID")
    assert row.startswith("04.12.2026;erika;K7;SKL-05;SKL;1;chat1;0,20;2,15")


def test_filename_is_safe(db):
    with db() as s:
        run = s.get(ModelTestRun, "r1")
        assert export.filename(run, "xlsx") == "Modelltest_K7_qwen_x_2026-12-04.xlsx"
