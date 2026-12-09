"""A test run as Excel workbook or CSV.

The sheet "Ergebnisse" uses the columns A..AH of the hand-kept test workbook,
so rows can be copied into it as they are; columns after AH add Claude's
reasoning and the runner's notes. "Zusammenfassung" has the figures per
category and Claude's assessment, "Setup" what the run depended on,
"Antworten" the full turns for reading.
"""

from __future__ import annotations

import csv
import io
from typing import Any, Dict, List

from src.modeltest import stats
from src.modeltest.catalog import category_of
from src.modeltest.db import ModelTestQuestion, ModelTestResult, ModelTestRun
from src.modeltest.grader import FIELDS

METRIC_COLUMNS = [
    "TTFT [s]",
    "Antwortzeit [s]",
    "Ausgabe-Tokens",
    "Input-Tokens (Summe)",
    "Kontext-Tokens",
    "Tokens/s",
    "tps_source",
    "Runden",
    "Tool-Calls",
    "Fehlerhafte Tool-Calls",
    "Sub-Agenten",
]
GRADE_TITLES = {
    "loop": "Schleife",
    "expected_tools_used": "Erwartete Tools genutzt",
    "solved": "Aufgabe gelöst",
    "rule_violations": "Regelverstöße (Anzahl)",
    "rag_source_found": "RAG: richtige Quelle gefunden",
    "rag_citations_correct": "RAG: Zitate korrekt",
    "rag_coverage": "RAG: Aussagen durch Quelle gedeckt (1–5)",
    "completeness": "Vollständigkeit (1–5)",
    "hallucination": "Halluzination",
    "skill_followed": "Skill korrekt geladen/befolgt",
    "maf_correct": "Externer Agent: Antwort korrekt",
    "score": "Subjektive Note (1–5)",
    "note": "Notizen",
}
# Workbook columns U..AH in order; AF ("Modell externer Agent") has no grade field.
GRADE_COLUMNS = [name for name, _, _, _ in FIELDS[:11]] + [None] + ["score", "note"]
HEADERS = (
    ["Datum", "Tester", "Konfig-ID", "Frage-ID", "Kategorie", "Lauf", "Chat-ID"]
    + METRIC_COLUMNS
    + ["Decode tok/s (vLLM, optional)", "Prefill tok/s (vLLM, optional)"]
    + [GRADE_TITLES[c] if c else "Modell externer Agent" for c in GRADE_COLUMNS]
    + ["Erfolg numerisch", "Begründung (Claude)", "Hinweise des Testlaufs", "Status"]
)
TEXT_NUMBERS = ("tps_source",)


def _data(db, run_id: str) -> Dict[str, Any]:
    run = db.get(ModelTestRun, run_id)
    if run is None:
        raise KeyError(run_id)
    results = (
        db.query(ModelTestResult)
        .filter_by(run_id=run_id)
        .order_by(ModelTestResult.run_no, ModelTestResult.id)
        .all()
    )
    order = {qid: i for i, qid in enumerate(run.question_ids or [])}
    results.sort(key=lambda r: (order.get(r.question_id, 999), r.run_no))
    cats = {q.id: q.category for q in db.query(ModelTestQuestion).all()}
    return {"run": run, "results": results, "cats": cats}


def result_rows(
    run: ModelTestRun, results: List[ModelTestResult], cats: Dict[str, str]
) -> List[List[Any]]:
    rows = []
    for r in results:
        m = r.metrics or {}
        g = r.grade or {}
        date = r.started_at or run.started_at or run.created_at
        row: List[Any] = [
            date.date() if date else None,
            run.started_by or "",
            run.label,
            r.question_id,
            cats.get(r.question_id) or category_of(r.question_id),
            r.run_no,
            r.session_id or "",
        ]
        row += [m.get(c) for c in METRIC_COLUMNS]
        row += [None, None]
        row += [g.get(c) if c else None for c in GRADE_COLUMNS]
        row += [
            stats.SUCCESS.get(g.get("solved")) if g else None,
            r.grade_reason or (f"nicht bewertet: {r.grade_error}" if r.grade_error else ""),
            "; ".join(r.notes or []),
            r.status,
        ]
        rows.append(row)
    return rows


def _put(ws, row: int, col: int, value: Any) -> None:
    cell = ws.cell(row, col)
    cell.value = value
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@"):
        cell.data_type = "s"  # text, not a formula Excel would refuse


def workbook(db, run_id: str) -> bytes:
    import openpyxl
    from openpyxl.styles import Alignment, Font

    d = _data(db, run_id)
    run, results, cats = d["run"], d["results"], d["cats"]
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Ergebnisse"
    for col, title in enumerate(HEADERS, start=1):
        ws.cell(1, col, title).font = Font(bold=True)
    for r_i, row in enumerate(result_rows(run, results, cats), start=2):
        for c_i, value in enumerate(row, start=1):
            _put(ws, r_i, c_i, value)
        ws.cell(r_i, 1).number_format = "DD.MM.YYYY"
    ws.freeze_panes = "E2"

    summary = stats.summarize(
        [
            {
                "question_id": r.question_id,
                "status": r.status,
                "grade": r.grade,
                "metrics": r.metrics,
            }
            for r in results
        ],
        cats,
    )
    zs = wb.create_sheet("Zusammenfassung")
    zs.append(
        [
            f"Test {run.label}: {run.model}",
            f"Endpoint {run.endpoint_id}",
            f"{run.runs} Läufe je Frage",
        ]
    )
    zs.append(
        [
            "Gestartet",
            run.started_at.isoformat(timespec="minutes") if run.started_at else "",
            "Beendet",
            run.finished_at.isoformat(timespec="minutes") if run.finished_at else "",
            "Status",
            run.status,
        ]
    )
    zs.append([])
    keys = [
        "answered",
        "graded",
        "success",
        "score",
        "hallucinations",
        "violations",
        "loops",
        "time_mean_s",
        "time_median_s",
        "tps_median",
        "tool_errors",
    ]
    titles = [
        "Beantwortet",
        "Bewertet",
        "Erfolg",
        "Note Ø",
        "Halluzinationen",
        "Regelverstöße",
        "Schleifen",
        "Zeit Ø [s]",
        "Zeit Median [s]",
        "Tokens/s Median",
        "Tool-Fehler",
    ]
    zs.append(["Kategorie"] + titles)
    for cell in zs[zs.max_row]:
        cell.font = Font(bold=True)
    for cat, fig in list(summary["by_category"].items()) + [("Gesamt", summary["total"])]:
        zs.append([cat] + [fig.get(k) for k in keys])
    zs.append([])
    zs.append(["Gesamtbewertung (Claude)"])
    zs[zs.max_row][0].font = Font(bold=True)
    for line in (run.assessment or "(noch keine)").splitlines():
        zs.append([line])
        _put(zs, zs.max_row, 1, line)

    ss = wb.create_sheet("Setup")
    snap = run.setup_snapshot or {}
    ss.append(["Schrittlimit", snap.get("max_rounds")])
    ss.append(["Prompt-Stil", snap.get("prompt_style")])
    ss.append(["Abgeschaltete Tools", ", ".join(snap.get("tools_off") or [])])
    ss.append(["Skills aus", ", ".join(k for k, v in (snap.get("skills") or {}).items() if not v)])
    ss.append(["Skills an", ", ".join(k for k, v in (snap.get("skills") or {}).items() if v)])
    ss.append(["Talos-Version", snap.get("talos_version")])
    ss.append(["Bewerter-Modell", run.grader_model or "– (aus)"])
    ss.append([])
    ss.append(["Einstellung", "Wert"])
    for k, v in sorted((run.options or {}).items()):
        ss.append([k, v if not isinstance(v, (list, dict)) else str(v)])

    an = wb.create_sheet("Antworten")
    an.append(["Frage-ID", "Lauf", "Turn", "Nutzer", "Antwort", "Endete mit"])
    for cell in an[1]:
        cell.font = Font(bold=True)
    for r in results:
        for n, turn in enumerate(r.turns or [], start=1):
            row = [
                r.question_id,
                r.run_no,
                n,
                turn.get("user", ""),
                (turn.get("answer") or "")[:32000],
                turn.get("stop_reason") or "",
            ]
            an.append([None] * len(row))
            for c_i, value in enumerate(row, start=1):
                _put(an, an.max_row, c_i, value)
    for sheet in (an,):
        for col, width in zip("ABCDEF", (12, 6, 6, 50, 100, 18)):
            sheet.column_dimensions[col].width = width
        for row in sheet.iter_rows(min_row=2):
            for cell in row:
                cell.alignment = Alignment(wrap_text=True, vertical="top")
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def csv_text(db, run_id: str) -> str:
    """The results sheet as CSV for a German Excel (semicolon, decimal comma)."""
    d = _data(db, run_id)
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=";", lineterminator="\r\n")
    writer.writerow(HEADERS)
    for row in result_rows(d["run"], d["results"], d["cats"]):
        out = []
        for value in row:
            if value is None:
                out.append("")
            elif isinstance(value, float):
                out.append(f"{value:.2f}".replace(".", ","))
            elif hasattr(value, "strftime"):
                out.append(value.strftime("%d.%m.%Y"))
            else:
                out.append(value)
        writer.writerow(out)
    return buf.getvalue()


def filename(run: ModelTestRun, ext: str) -> str:
    import re

    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"Modelltest_{run.label}_{run.model}")[:80]
    date = run.started_at or run.created_at
    return f"{safe}_{date.strftime('%Y-%m-%d') if date else ''}.{ext}"
