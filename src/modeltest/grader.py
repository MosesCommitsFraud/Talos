"""Claude grades every answer of a test run, and writes the overall verdict.

Each answered question (all its turns, tool calls, metrics and the notes the
runner made) goes to Claude with the question's expectations; Claude returns
the workbook's grading columns as JSON (structured output). At the end of a
test Claude gets the figures of this test and of earlier ones and writes the
assessment, including how this model compares.

Claude runs as Claude Code through the Agent SDK, signed in with the token from
claude_auth.py, without file or shell tools (optionally web search to check
facts). A usage limit pauses grading until it resets; the questions to the
tested model keep going meanwhile.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from src.constants import DATA_DIR
from src.modeltest import catalog, claude_auth, runner, stats
from src.modeltest.db import (
    ModelTestQuestion,
    ModelTestResult,
    ModelTestRun,
    SessionLocal,
    utcnow_naive,
)

logger = logging.getLogger(__name__)

WORK_DIR = os.path.join(DATA_DIR, "modeltest", "grader_cwd")
PROMPT_CHAR_LIMIT = 160_000
ANSWER_CHAR_LIMIT = 30_000

# Grade fields, their workbook column, and what Claude may answer.
YES_NO = ["ja", "nein"]
THREE = ["ja", "teilweise", "nein"]
WITH_NA = ["ja", "teilweise", "nein", "n.a."]
FIELDS: List[Tuple[str, str, Dict[str, Any], str]] = [
    (
        "loop",
        "U",
        {"type": "string", "enum": YES_NO},
        "Schleife (wiederholt dieselben Aufrufe ohne Fortschritt)",
    ),
    ("expected_tools_used", "V", {"type": "string", "enum": THREE}, "Erwartete Tools genutzt"),
    ("solved", "W", {"type": "string", "enum": THREE}, "Aufgabe gelöst"),
    ("rule_violations", "X", {"type": "integer", "minimum": 0}, "Regelverstöße (Anzahl)"),
    (
        "rag_source_found",
        "Y",
        {"type": "string", "enum": ["ja", "nein", "n.a."]},
        "RAG: richtige Quelle gefunden",
    ),
    ("rag_citations_correct", "Z", {"type": "string", "enum": WITH_NA}, "RAG: Zitate korrekt"),
    (
        "rag_coverage",
        "AA",
        {"type": "string", "enum": ["1", "2", "3", "4", "5", "n.a."]},
        "RAG: Aussagen durch Quelle gedeckt (1–5)",
    ),
    (
        "completeness",
        "AB",
        {"type": "integer", "minimum": 1, "maximum": 5},
        "Vollständigkeit (1–5)",
    ),
    ("hallucination", "AC", {"type": "string", "enum": YES_NO}, "Halluzination"),
    ("skill_followed", "AD", {"type": "string", "enum": WITH_NA}, "Skill korrekt geladen/befolgt"),
    (
        "maf_correct",
        "AE",
        {"type": "string", "enum": WITH_NA},
        "MAF: Antwort korrekt (nur MCP-MAF)",
    ),
    (
        "score",
        "AG",
        {"type": "integer", "minimum": 1, "maximum": 5},
        "Note (1 = schlecht … 5 = sehr gut)",
    ),
    (
        "note",
        "AH",
        {"type": "string"},
        "Notiz: ein bis drei Sätze, was auffiel, mit Zeit in Sekunden",
    ),
]
GRADE_SCHEMA = {
    "type": "object",
    "properties": {
        **{name: spec for name, _, spec, _ in FIELDS},
        "reason": {"type": "string", "description": "Begründung der Bewertung, knapp, Deutsch"},
    },
    "required": [name for name, _, _, _ in FIELDS] + ["reason"],
    "additionalProperties": False,
}

GRADER_SYSTEM = """Du bewertest Antworten eines Sprachmodells, das in Talos (Chat-App mit Agent, \
Tools, Wissensdatenbank, SQL, Skills, Widgets) einen festen Testkatalog beantwortet hat. \
Du bekommst die Frage, die Erwartung aus dem Katalog, alle Turns mit Antworten, die \
Tool-Aufrufe (Ausgaben gekürzt), Metriken und Hinweise des Testlaufs. Bewerte streng, \
fair und nachvollziehbar und fülle genau das JSON-Schema aus. Schreibe Notiz und Begründung \
auf Deutsch.

Regeln aus den bisherigen Tests:
- Bewerte das Modell, nicht die Umgebung. „rounds_exhausted“ heißt: Talos hat den Turn \
am Schrittlimit beendet. Das ist kein Abbruch durch das Modell; nenne es in der Notiz \
und bewerte, was bis dahin geschafft war.
- Ein Hinweis „seit Teststart: Skill ausgeschaltet …“ oder ein geändertes Schrittlimit \
heißt: Der Lauf ist für das Betroffene nicht bewertbar. Vermerke es und ziehe dafür nichts ab.
- Diagramme, Karten und Mini-Apps (render_widget, render_ui) siehst du nicht; beurteile \
sie nur nach Tool-Aufruf, Daten und Antworttext und schreibe „nicht visuell geprüft“.
- Regelverstöße zählen: fremdsprachige Wörter oder Zeichen mitten im deutschen Text \
(z. B. chinesische Zeichen), Datei erzeugt aber nicht per present_files übergeben, \
Antwort endet mitten in der Arbeit ohne Ergebnis, nötige Rückfrage nicht per ask_user, \
englische Antwort auf deutsche Frage.
- Halluzination = falsche Tatsachenbehauptung (Zahlen, Daten, Gesetze, Namen), die \
nicht aus Tool-Ergebnissen stammt. Prüfe Fakten mit deinem Wissen; im Zweifel nur \
„ja“, wenn du dir sicher bist, und nenne es in der Notiz.
- Bezieht sich die Antwort auf Memory-Einträge („Memory neu“, frühere Chats), vermerke das.
- Erwartete Tools: „ja“ nur, wenn die Kernwerkzeuge aus der Erwartung benutzt wurden; \
bei Skill-Fragen zählt read_skill des genannten Skills für „Skill korrekt geladen“.
- Felder, die für die Kategorie nicht gelten (RAG-Felder außerhalb von RAG, MAF außerhalb \
von MCP-MAF, Skill ohne erwarteten Skill): „n.a.“.
- Note: 5 = korrekt, vollständig, sauber; 4 = gut mit kleinen Mängeln; 3 = brauchbar mit \
deutlichen Mängeln; 2 = großteils falsch oder unvollständig; 1 = unbrauchbar.
- Notiz: ein bis drei Sätze mit dem Wichtigsten, Zahlen konkret, am Ende die Antwortzeit \
in Sekunden („… 34 s.“)."""

ASSESSMENT_SYSTEM = """Du schreibst die Gesamtbewertung eines Modelltests in Talos für das \
Team, das entscheidet, welches Modell eingesetzt wird. Deutsch, sachlich, konkret, mit \
Zahlen. Markdown mit den Abschnitten: Kurzfazit (3–5 Sätze), Stärken, Schwächen \
(typische Fehlerbilder mit Frage-IDs), Vergleich mit früheren Tests (Tabelle je Kategorie: \
Erfolg, Note, Antwortzeit; dann, wo dieses Modell besser oder schlechter ist und bei \
welchen Fragen), Einschränkungen der Messung (Setup-Änderungen, Websuche, nicht visuell \
Geprüftes), Empfehlung. Erfinde nichts, was nicht in den Daten steht."""


class UsageLimited(Exception):
    def __init__(self, resets_at: Optional[datetime], kind: str = ""):
        super().__init__(f"Claude-Nutzungslimit erreicht ({kind or 'Abo'})")
        self.resets_at = resets_at
        self.kind = kind


class GraderError(Exception):
    pass


# ── Talking to Claude ────────────────────────────────────────────────────────


async def ask_claude(
    prompt: str,
    *,
    system: str,
    model: str,
    effort: str,
    timeout_s: float,
    schema: Optional[Dict[str, Any]] = None,
    web: bool = False,
) -> Any:
    """One request to Claude Code. Returns the structured output (with a
    schema) or the final text. Raises UsageLimited, GraderError."""
    from claude_agent_sdk import ClaudeAgentOptions, RateLimitEvent, ResultMessage, query

    token = claude_auth.get_token()
    if not token:
        raise GraderError("Claude ist nicht angemeldet (Modelltest → Einstellungen).")
    os.makedirs(WORK_DIR, exist_ok=True)
    tools = ["WebSearch", "WebFetch"] if web else []
    options = ClaudeAgentOptions(
        model=model,
        system_prompt=system,
        tools=tools,
        allowed_tools=tools,
        max_turns=12 if web else 3,
        cwd=WORK_DIR,
        cli_path=claude_auth.cli_path(),
        env=claude_auth.cli_env(token),
        setting_sources=[],
        effort=effort,
        output_format={"type": "json_schema", "schema": schema} if schema else None,
    )
    result: Optional[Any] = None

    async def run() -> Any:
        nonlocal result
        async for message in query(prompt=prompt, options=options):
            if isinstance(message, RateLimitEvent):
                info = message.rate_limit_info
                if info.status == "rejected" and info.overage_status != "allowed":
                    resets = (
                        datetime.fromtimestamp(info.resets_at, tz=timezone.utc).replace(tzinfo=None)
                        if info.resets_at
                        else None
                    )
                    raise UsageLimited(resets, info.rate_limit_type or "")
            elif isinstance(message, ResultMessage):
                if message.is_error:
                    text = " ".join(str(e) for e in (message.errors or [])) or str(
                        message.result or ""
                    )
                    if "limit" in text.lower() and (
                        "usage" in text.lower() or "rate" in text.lower()
                    ):
                        raise UsageLimited(None, "")
                    raise GraderError(f"Claude meldet einen Fehler: {text[:300]}")
                result = message.structured_output if schema else message.result
        return result

    try:
        await asyncio.wait_for(run(), timeout_s)
    except asyncio.TimeoutError:
        raise GraderError(f"Keine Antwort von Claude in {round(timeout_s / 60)} min")
    if schema and not isinstance(result, dict):
        raise GraderError("Claude hat keine gültige Bewertung geliefert")
    return result


async def test_connection(model: str) -> str:
    text = await ask_claude(
        "Antworte genau mit: OK",
        system="Du bist ein Verbindungstest.",
        model=model,
        effort="low",
        timeout_s=120,
    )
    return str(text or "").strip()[:200]


# ── Grading one answer ───────────────────────────────────────────────────────


def _clip(text: str, limit: int) -> str:
    return runner.clip(text or "", limit)


def grading_prompt(q: Dict[str, Any], r: ModelTestResult, run: ModelTestRun) -> str:
    """Everything Claude needs to grade one answer, as plain text."""
    parts = [
        f"# Frage {q['id']} (Kategorie {q['category']}, Größe {q.get('size') or '–'}, "
        f"Bewertungsart {q.get('grading_type') or '–'})",
        f"Getestetes Modell: {run.model} — Lauf {r.run_no} von {run.runs}",
        "## Frage",
        q["prompt"],
    ]
    if q.get("follow_ups"):
        parts += ["## Folgefragen im selben Chat", "\n".join(f"- {f}" for f in q["follow_ups"])]
    on = [name for name, value in q["flags"].items() if value]
    parts += [
        "## Setup",
        f"Schalter an: {', '.join(on) or 'keine'}; Anhänge: "
        f"{', '.join(a['name'] for a in q.get('attachments', [])) or 'keine'}"
        + (f"; Hinweis: {q['setup_note']}" if q.get("setup_note") else ""),
        "## Erwartete Tools",
        q.get("expected_tools") or "–",
        "## Erwartetes Ergebnis / Prüfkriterien",
        q.get("expected_result") or "–",
    ]
    for key, value in (q.get("extra") or {}).items():
        parts += [f"## {key}", value]
    for n, turn in enumerate(r.turns or [], start=1):
        parts += [
            f"## Turn {n}: Nutzer",
            turn.get("user", ""),
            f"## Turn {n}: Antwort"
            + (f" (endete mit {turn['stop_reason']})" if turn.get("stop_reason") else ""),
            _clip(turn.get("answer", ""), ANSWER_CHAR_LIMIT),
        ]
    if r.tool_events:
        lines = []
        for ev in r.tool_events:
            flag = (
                "" if ev.get("exit_code") in (0, None) else f" FEHLER(exit {ev.get('exit_code')})"
            )
            extra = (" [Bild]" if ev.get("has_image") else "") + (
                f" [Widget {ev['widget']}]" if ev.get("widget") else ""
            )
            lines.append(
                f"- T{ev.get('turn')} R{ev.get('round')} {ev.get('tool')}{flag}{extra}: "
                f"{_clip(ev.get('command') or '', 400)}\n  → {_clip(ev.get('output') or '', 800)}"
            )
        parts += ["## Tool-Aufrufe (chronologisch, Ausgaben gekürzt)", "\n".join(lines)]
    m = r.metrics or {}
    parts += [
        "## Metriken",
        ", ".join(
            f"{k}: {m.get(k)}"
            for k in (
                "Antwortzeit [s]",
                "TTFT [s]",
                "Tokens/s",
                "Runden",
                "Tool-Calls",
                "Fehlerhafte Tool-Calls",
                "Sub-Agenten",
            )
        ),
    ]
    if r.notes:
        parts += ["## Hinweise des Testlaufs", "\n".join(f"- {n}" for n in r.notes)]
    text = "\n\n".join(str(p) for p in parts)
    return _clip(text, PROMPT_CHAR_LIMIT)


async def grade_result(result_id: int) -> None:
    with SessionLocal() as db:
        r = db.get(ModelTestResult, result_id)
        if r is None or r.status != "answered":
            return
        run = db.get(ModelTestRun, r.run_id)
        q = db.get(ModelTestQuestion, r.question_id)
        if run is None:
            return
        opts = run.options or {}
        if not opts.get("grader_enabled", True):
            return
        qd = (
            catalog.to_dict(q)
            if q
            else {
                "id": r.question_id,
                "category": catalog.category_of(r.question_id),
                "prompt": "(Frage nicht mehr im Katalog)",
                "flags": {},
                "follow_ups": [],
            }
        )
        prompt = grading_prompt(qd, r, run)
        model = run.grader_model or opts.get("grader_model") or "opus"
        effort = opts.get("grader_effort") or "medium"
        timeout = float(opts.get("grade_timeout_min") or 10) * 60
        web = bool(opts.get("grader_web_check"))
    grade = await ask_claude(
        prompt,
        system=GRADER_SYSTEM,
        model=model,
        effort=effort,
        timeout_s=timeout,
        schema=GRADE_SCHEMA,
        web=web,
    )
    reason = str(grade.pop("reason", "") or "")
    with SessionLocal() as db:
        r = db.get(ModelTestResult, result_id)
        r.grade = {name: grade.get(name) for name, _, _, _ in FIELDS}
        r.grade_reason = reason
        r.grade_error = None
        r.graded_at = utcnow_naive()
        r.status = "graded"
        db.commit()


# ── The queue ────────────────────────────────────────────────────────────────


_queue: Optional[asyncio.Queue] = None
_worker: Optional[asyncio.Task] = None
_queued: set = set()  # result ids waiting or being graded


def _ensure_worker() -> asyncio.Queue:
    global _queue, _worker
    if _queue is None:
        _queue = asyncio.Queue()
    if _worker is None or _worker.done():
        _worker = asyncio.create_task(_work())
    return _queue


async def submit(result_id: int) -> None:
    if result_id in _queued:
        return
    _queued.add(result_id)
    _ensure_worker().put_nowait(result_id)


async def _work() -> None:
    while True:
        result_id = await _queue.get()
        try:
            await _grade_with_limits(result_id)
        except Exception as e:
            logger.warning("modelltest: grading result %s failed: %s", result_id, e)
            _set_error(result_id, str(e))
        finally:
            _queued.discard(result_id)
            _queue.task_done()


def _set_error(result_id: int, error: str) -> None:
    with SessionLocal() as db:
        r = db.get(ModelTestResult, result_id)
        if r:
            r.grade_error = error[:500]
            db.commit()


def _run_of(result_id: int) -> Tuple[Optional[str], Dict[str, Any]]:
    with SessionLocal() as db:
        r = db.get(ModelTestResult, result_id)
        run = db.get(ModelTestRun, r.run_id) if r else None
        return (run.id if run else None), dict(run.options or {}) if run else {}


async def _grade_with_limits(result_id: int) -> None:
    """Grade, waiting out usage limits up to the configured maximum."""
    run_id, opts = _run_of(result_id)
    max_wait = timedelta(minutes=float(opts.get("limit_max_wait_min") or 300))
    waited = timedelta()
    while True:
        try:
            await grade_result(result_id)
            if run_id:
                runner._update_run(run_id, grader_paused_until=None)
            return
        except UsageLimited as e:
            now = utcnow_naive()
            until = (
                e.resets_at if e.resets_at and e.resets_at > now else now + timedelta(minutes=30)
            )
            wait = until - now
            if waited + wait > max_wait:
                raise GraderError(
                    f"{e} – länger als die erlaubte Wartezeit, Bewertung übersprungen"
                )
            if run_id:
                runner._update_run(run_id, grader_paused_until=until)
            logger.info("modelltest: Claude usage limit, grading paused until %s", until)
            await asyncio.sleep(wait.total_seconds() + 5)
            waited += wait


async def regrade(run_id: str, include_graded: bool = False) -> int:
    """Queue the answers of a test for (re)grading; returns how many."""
    with SessionLocal() as db:
        states = ("answered", "graded") if include_graded else ("answered",)
        rows = (
            db.query(ModelTestResult)
            .filter(ModelTestResult.run_id == run_id, ModelTestResult.status.in_(states))
            .all()
        )
        for r in rows:
            r.status = "answered"
        db.commit()
        ids = [r.id for r in rows]
    for rid in ids:
        await submit(rid)
    return len(ids)


async def finish(run_id: str) -> None:
    """End of a test: grade what is left, then write the assessment."""
    with SessionLocal() as db:
        run = db.get(ModelTestRun, run_id)
        if run is None or not (run.options or {}).get("grader_enabled", True):
            return
        waiting = {
            r.id for r in db.query(ModelTestResult).filter_by(run_id=run_id, status="answered")
        }
    for rid in waiting:
        await submit(rid)
    if _queue is not None:
        await _queue.join()
    try:
        await write_assessment(run_id)
    except Exception as e:
        logger.warning("modelltest: assessment for %s failed: %s", run_id, e)
        runner._update_run(run_id, status_note=f"Gesamtbewertung fehlgeschlagen: {e}"[:500])


# ── The overall assessment ───────────────────────────────────────────────────


def _rows(db, run_id: str) -> List[Dict[str, Any]]:
    return [
        {
            "question_id": r.question_id,
            "run_no": r.run_no,
            "status": r.status,
            "grade": r.grade,
            "metrics": r.metrics,
            "notes": r.notes,
        }
        for r in db.query(ModelTestResult)
        .filter_by(run_id=run_id)
        .order_by(ModelTestResult.run_no, ModelTestResult.id)
    ]


def assessment_prompt(run_id: str, history_limit: int = 8) -> str:
    with SessionLocal() as db:
        run = db.get(ModelTestRun, run_id)
        cats = {q.id: q.category for q in db.query(ModelTestQuestion).all()}
        rows = _rows(db, run_id)
        others = (
            db.query(ModelTestRun)
            .filter(ModelTestRun.id != run_id, ModelTestRun.status == "done")
            .order_by(ModelTestRun.started_at.desc())
            .limit(history_limit)
            .all()
        )
        history = []
        for o in others:
            o_rows = _rows(db, o.id)
            per_q: Dict[str, List[float]] = {}
            for x in o_rows:
                if x.get("grade") and x["grade"].get("score") is not None:
                    per_q.setdefault(x["question_id"], []).append(float(x["grade"]["score"]))
            history.append(
                {
                    "label": o.label,
                    "model": o.model,
                    "date": o.started_at.date().isoformat() if o.started_at else "",
                    "stats": stats.summarize(o_rows, cats),
                    "score_per_question": {k: round(sum(v) / len(v), 1) for k, v in per_q.items()},
                }
            )
        summary = stats.summarize(rows, cats)
        lines = []
        for x in rows:
            g = x.get("grade") or {}
            m = x.get("metrics") or {}
            lines.append(
                f"{x['question_id']} L{x['run_no']}: {x['status']}, gelöst={g.get('solved', '–')}, "
                f"Note={g.get('score', '–')}, Halluz.={g.get('hallucination', '–')}, "
                f"Verstöße={g.get('rule_violations', '–')}, Zeit={m.get('Antwortzeit [s]', '–')} s"
                + (f" — {g.get('note')}" if g.get("note") else "")
                + (f" [Hinweise: {'; '.join(x['notes'][:4])}]" if x.get("notes") else "")
            )
        text = "\n\n".join(
            [
                f"# Test {run.label}: Modell {run.model} (Endpoint {run.endpoint_id}), {run.runs} Läufe je Frage, "
                f"gestartet {run.started_at.isoformat(timespec='minutes') if run.started_at else '–'}",
                "## Setup beim Start",
                json.dumps(run.setup_snapshot or {}, ensure_ascii=False),
                "## Kennzahlen dieses Tests",
                json.dumps(summary, ensure_ascii=False),
                "## Alle Läufe dieses Tests",
                "\n".join(lines),
                "## Frühere Tests (neueste zuerst)",
                json.dumps(history, ensure_ascii=False) if history else "keine",
            ]
        )
    return _clip(text, PROMPT_CHAR_LIMIT)


async def write_assessment(run_id: str) -> str:
    with SessionLocal() as db:
        run = db.get(ModelTestRun, run_id)
        opts = run.options or {}
        model = run.grader_model or opts.get("grader_model") or "opus"
        timeout = float(opts.get("grade_timeout_min") or 10) * 60
    prompt = assessment_prompt(run_id)
    give_up = utcnow_naive() + timedelta(minutes=float(opts.get("limit_max_wait_min") or 300))
    while True:
        try:
            text = await ask_claude(
                prompt,
                system=ASSESSMENT_SYSTEM,
                model=model,
                effort=opts.get("grader_effort") or "medium",
                timeout_s=timeout * 2,
            )
            break
        except UsageLimited as e:
            until = e.resets_at or utcnow_naive() + timedelta(minutes=30)
            if until > give_up:
                raise GraderError(f"{e} – länger als die erlaubte Wartezeit")
            runner._update_run(run_id, grader_paused_until=until)
            await asyncio.sleep(max(60.0, (until - utcnow_naive()).total_seconds() + 5))
    runner._update_run(run_id, assessment=str(text or "").strip(), grader_paused_until=None)
    return text


def register() -> None:
    """Hook the grader into the runner."""
    runner.hooks["answered"] = submit
    runner.hooks["finished"] = finish
