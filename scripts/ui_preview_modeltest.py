"""Mock of /api/admin/model-tests/* for scripts/ui_preview.py.

A started run advances with the clock (one question every few seconds, graded
a moment later), so the live view can be previewed without a model or Claude.
"""

from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone

BASE = "/api/admin/model-tests"
STEP_S = 4.0

SCHEMA = {
    "numbers": {
        "runs": {"default": 3, "min": 1, "max": 10},
        "turn_timeout_min": {"default": 45, "min": 1, "max": 240},
        "question_timeout_min": {"default": 90, "min": 1, "max": 600},
        "run_max_hours": {"default": 0, "min": 0, "max": 168},
        "pause_between_turns_s": {"default": 5, "min": 0, "max": 600},
        "pause_between_questions_s": {"default": 10, "min": 0, "max": 3600},
        "grade_timeout_min": {"default": 10, "min": 1, "max": 60},
        "limit_max_wait_min": {"default": 300, "min": 0, "max": 1440},
    },
    "choices": {
        "reasoning_effort": {"default": "low", "options": ["none", "low", "medium", "high"]},
        "grader_model": {"default": "opus", "options": ["opus", "sonnet", "haiku"]},
        "grader_effort": {"default": "medium", "options": ["low", "medium", "high", "max"]},
    },
    "flags": {"grader_enabled": True, "grader_web_check": False},
}
CONFIG: dict = {k: v["default"] for k, v in SCHEMA["numbers"].items()}
CONFIG.update({k: v["default"] for k, v in SCHEMA["choices"].items()})
CONFIG.update(SCHEMA["flags"])


def _q(qid: str, cat: str, prompt: str, **kw) -> dict:
    return {
        "id": qid,
        "category": cat,
        "size": kw.get("size", "M"),
        "subcategory": kw.get("sub", ""),
        "prompt": prompt,
        "follow_ups": kw.get("follow_ups", []),
        "flags": {
            "rag": cat == "RAG",
            "db": cat == "SQL",
            "web": kw.get("web", False),
            "deep_research": False,
        },
        "attachments": kw.get("attachments", []),
        "setup_note": "",
        "expected_tools": kw.get("tools", ""),
        "expected_result": kw.get("expected", ""),
        "grading_type": kw.get("grading", "prüfbar"),
        "author": "Tester",
        "extra": kw.get("extra", {}),
        "enabled": True,
        "sort": kw.get("sort", 0),
    }


QUESTIONS: list[dict] = [
    _q(
        "ALG-01",
        "ALG",
        "Fasse den Unterschied zwischen FIFO und LIFO in drei Sätzen zusammen.",
        sub="Wissen",
        grading="subjektiv",
    ),
    _q(
        "ALG-02", "ALG", "Wie spät ist es gerade in Tokio?", sub="Web", web=True, tools="web_search"
    ),
    _q(
        "ALG-03",
        "ALG",
        "Lies die angehängte CSV und nenne die drei umsatzstärksten Regionen.",
        sub="Datei",
        attachments=[{"name": "sales.csv"}],
        tools="python",
        expected="Nord, West, Süd",
        follow_ups=["Und als Balkendiagramm?"],
    ),
    _q(
        "SQL-01",
        "SQL",
        "Wie viele offene Aufträge gibt es aktuell?",
        tools="sql_query",
        expected="Zahl aus der Referenzabfrage",
        extra={
            "Referenz-SQL": "SELECT COUNT(*) FROM Auftrag WHERE Status = 'offen'",
            "Toleranz": "0",
        },
    ),
    _q(
        "SQL-02",
        "SQL",
        "Welche fünf Kunden hatten 2025 den höchsten Umsatz?",
        tools="sql_query",
        extra={"Toleranz": "1 %"},
    ),
    _q(
        "RAG-01",
        "RAG",
        "Was steht in der Reisekostenrichtlinie zur Hotelobergrenze?",
        tools="rag_search",
        extra={"Erwartete Quelle": "Reisekostenrichtlinie.pdf", "Abschnitt": "4.2"},
    ),
    _q(
        "SKL-01",
        "SKL",
        "Erstelle eine Abweichungsanalyse für Kostenstelle 4711.",
        extra={"Skill": "abweichungsanalyse"},
        grading="Checkliste",
    ),
    _q(
        "MCP-01",
        "MCP",
        "Prognostiziere den Absatz der nächsten 6 Monate aus sales.csv.",
        tools="autots_forecast",
        attachments=[{"name": "sales.csv"}],
    ),
]
for i, q in enumerate(QUESTIONS):
    q["sort"] = i

RUNS: dict[str, dict] = {}
CLAUDE: dict = {
    "token": False,
    "saved_login": False,
    "login": {"state": "idle"},
    "cli": {"version": "2.1.332", "source": "bundled"},
    "update": {"state": "idle"},
}
CLI_SIZE = 411_100_672


def _iso(ts: float | None) -> str | None:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat() if ts else None


def _grade(i: int, cat: str) -> dict:
    score = [5, 4, 3, 5, 2, 4, 5, 3][i % 8]
    g = {
        "loop": "nein",
        "expected_tools_used": "ja" if score >= 3 else "teilweise",
        "solved": "ja" if score >= 4 else ("teilweise" if score == 3 else "nein"),
        "rule_violations": 0 if score >= 3 else 1,
        "completeness": score,
        "hallucination": "nein" if score >= 3 else "ja",
        "score": score,
        "note": "Antwort korrekt und belegt." if score >= 4 else "Zahl weicht von der Referenz ab.",
    }
    if cat == "RAG":
        g.update(rag_source_found="ja", rag_citations_correct="ja", rag_coverage="vollständig")
    if cat == "SKL":
        g["skill_followed"] = "ja"
    if cat == "MCP":
        g["maf_correct"] = "ja"
    return g


def _seed_done_run(label: str, model: str, offset_days: int, shift: int) -> None:
    rid = uuid.uuid4().hex[:12]
    t0 = time.time() - offset_days * 86400
    run = _new_run(rid, label, model, 1, t0)
    run["status"] = "done"
    run["finished_at"] = t0 + 3600
    for i, r in enumerate(run["results"]):
        r["status"] = "graded"
        r["grade"] = _grade(i + shift, r["category"])
        r["duration_s"] = 40 + 17 * ((i + shift) % 5)
        r["metrics"] = {
            "Antwortzeit [s]": r["duration_s"],
            "Tokens/s": 38 - shift * 6 + i % 3,
            "Tool-Calls": 2 + i % 4,
            "Fehlerhafte Tool-Calls": 1 if i == 2 else 0,
        }
    run["assessment"] = (
        f"## Gesamtbewertung {label}\n\n**Stärken:** SQL-Fragen sicher, Quellen bei RAG korrekt zitiert.\n\n"
        "**Schwächen:** Rechenfehler bei der CSV-Auswertung, eine Halluzination bei SQL-02.\n\n"
        "**Vergleich:** Etwas schneller als der vorige Lauf, Noten im Mittel gleich."
    )
    RUNS[rid] = run


def _new_run(
    rid: str, label: str, model: str, runs: int, t0: float, note: str | None = None, ids=None
) -> dict:
    qs = [q for q in QUESTIONS if not ids or q["id"] in ids]
    results = []
    n = 0
    for run_no in range(1, runs + 1):
        for q in qs:
            n += 1
            results.append(
                {
                    "id": n,
                    "question_id": q["id"],
                    "category": q["category"],
                    "run_no": run_no,
                    "status": "pending",
                    "session_id": None,
                    "started_at": None,
                    "finished_at": None,
                    "duration_s": None,
                    "metrics": {},
                    "notes": [],
                    "grade": None,
                    "grade_error": None,
                }
            )
    return {
        "id": rid,
        "label": label,
        "note": note,
        "endpoint_id": "lan-27b",
        "model": model,
        "runs": runs,
        "questions": len(qs),
        "status": "running",
        "status_note": None,
        "grader_model": CONFIG["grader_model"],
        "started_by": "admin",
        "created_at": t0,
        "started_at": t0,
        "finished_at": None,
        "options": dict(CONFIG),
        "setup_snapshot": {
            "agent_max_rounds": 0,
            "prompt_style": "lean",
            "tools_off": [],
            "skills_off": ["dashboard"],
        },
        "setup_changes": [],
        "assessment": None,
        "results": results,
    }


def _advance(run: dict) -> None:
    if run["status"] != "running":
        return
    elapsed = time.time() - run["started_at"]
    asked = int(elapsed // STEP_S)
    for i, r in enumerate(run["results"]):
        start = run["started_at"] + i * STEP_S
        if i < asked:
            if r["status"] in ("pending", "running"):
                r["status"] = "answered"
                r["started_at"] = start
                r["finished_at"] = start + STEP_S
                r["duration_s"] = 30 + 11 * (i % 6)
                r["session_id"] = f"mock-{run['id']}-{r['id']}"
                r["metrics"] = {
                    "Antwortzeit [s]": r["duration_s"],
                    "Tokens/s": 41 + i % 4,
                    "Tool-Calls": 1 + i % 5,
                }
                if i == 4:
                    r["notes"] = ["Turn 1: rounds_exhausted"]
            if r["status"] == "answered" and elapsed > (i + 1.5) * STEP_S:
                r["status"] = "graded"
                r["grade"] = _grade(i, r["category"])
        elif i == asked:
            r["status"] = "running"
            r["started_at"] = start
    if asked >= len(run["results"]):
        run["status"] = "done"
        run["finished_at"] = time.time()
        run["assessment"] = (
            "## Gesamtbewertung\n\nDas Modell löst die meisten Fragen sicher. **Schwach:** SQL-02 "
            "(falsche Summe) und die CSV-Auswertung.\n\n**Vergleich zu K1:** gleiche Noten, etwa 20 % schneller."
        )


def _summary(run: dict) -> dict:
    _advance(run)
    res = run["results"]
    cur = next((r for r in res if r["status"] == "running"), None)
    keys = (
        "id label note endpoint_id model runs questions status status_note grader_model started_by"
    ).split()
    out = {k: run[k] for k in keys}
    out.update(
        current_question=cur["question_id"] if cur else None,
        current_run=cur["run_no"] if cur else None,
        grader_paused_until=None,
        created_at=_iso(run["created_at"]),
        started_at=_iso(run["started_at"]),
        finished_at=_iso(run["finished_at"]),
        progress={
            "total": len(res),
            "asked": sum(r["status"] in ("answered", "graded", "failed") for r in res),
            "graded": sum(r["status"] == "graded" for r in res),
            "failed": sum(r["status"] == "failed" for r in res),
            "skipped": sum(r["status"] == "skipped" for r in res),
        },
        has_assessment=bool(run["assessment"]),
    )
    return out


def _row(r: dict) -> dict:
    out = {k: v for k, v in r.items() if k != "category"}
    out["started_at"] = _iso(r["started_at"])
    out["finished_at"] = _iso(r["finished_at"])
    return out


def _figures(rows: list[dict]) -> dict:
    graded = [r for r in rows if r["grade"]]
    times = sorted(r["duration_s"] for r in rows if r["duration_s"])
    tps = sorted(r["metrics"].get("Tokens/s") for r in rows if r["metrics"].get("Tokens/s"))
    scores = [r["grade"]["score"] for r in graded]
    return {
        "answered": sum(r["status"] in ("answered", "graded") for r in rows),
        "graded": len(graded),
        "success": (sum(r["grade"]["solved"] == "ja" for r in graded) / len(graded))
        if graded
        else None,
        "score": (sum(scores) / len(scores)) if scores else None,
        "hallucinations": sum(r["grade"]["hallucination"] == "ja" for r in graded),
        "violations": sum(r["grade"]["rule_violations"] for r in graded),
        "loops": 0,
        "time_mean_s": (sum(times) / len(times)) if times else None,
        "time_median_s": times[len(times) // 2] if times else None,
        "tps_median": tps[len(tps) // 2] if tps else None,
        "tool_errors": 0,
    }


def _compare(run: dict) -> dict:
    out = _summary(run)
    cats = sorted({r["category"] for r in run["results"]})
    per_q: dict[str, list[int]] = {}
    for r in run["results"]:
        if r["grade"]:
            per_q.setdefault(r["question_id"], []).append(r["grade"]["score"])
    out["stats"] = {
        "total": _figures(run["results"]),
        "by_category": {
            c: _figures([r for r in run["results"] if r["category"] == c]) for c in cats
        },
    }
    out["score_per_question"] = {k: sum(v) / len(v) for k, v in per_q.items()}
    return out


def _result_detail(run: dict, r: dict) -> dict:
    out = _row(r)
    q = next((x for x in QUESTIONS if x["id"] == r["question_id"]), None)
    answer = "Die drei umsatzstärksten Regionen sind **Nord** (412 T€), **West** (388 T€) und **Süd** (301 T€)."
    out.update(
        turns=[{"user": q["prompt"] if q else "", "answer": answer, "stop_reason": "end_turn"}]
        if r["status"] in ("answered", "graded")
        else [],
        tool_events=[
            {
                "turn": 1,
                "round": 1,
                "tool": "python",
                "command": "import pandas as pd\ndf = pd.read_csv('sales.csv')\ndf.groupby('region').umsatz.sum().nlargest(3)",
                "output": "region\nNord    412000\nWest    388000\nSüd     301000",
                "exit_code": 0,
                "has_image": False,
                "widget": None,
            }
        ]
        if r["status"] in ("answered", "graded")
        else [],
        grade_reason="Zahlen stimmen mit der Referenz überein, Tool wie erwartet genutzt."
        if r["grade"]
        else None,
        question=q,
    )
    return out


_seed_done_run("K1 27B local", "Qwen3.6-27B", 14, 2)
_seed_done_run("K2 27B FP8 cloud", "Qwen3.6-27B-FP8", 7, 0)


def handle(method: str, path: str, query: dict, data: dict):
    """Returns (status, payload) for a model test route, or None for other paths."""
    if not path.startswith(BASE):
        return None
    sub = path[len(BASE) :].strip("/")
    parts = sub.split("/") if sub else []

    if parts[:1] == ["catalog"]:
        if len(parts) == 1 and method == "GET":
            return 200, {"questions": QUESTIONS, "categories": ["ALG", "SQL", "RAG", "SKL", "MCP"]}
        if len(parts) == 1 and method == "POST":
            q = _q(
                data.get("id") or "NEU-01", data.get("category") or "ALG", data.get("prompt") or ""
            )
            q.update({k: v for k, v in data.items() if k in q})
            QUESTIONS.append(q)
            return 200, q
        if parts[1:] == ["import"]:
            return 200, {
                "created": 0,
                "updated": len(QUESTIONS),
                "removed": 0,
                "warnings": ["Mock: nichts importiert"],
            }
        q = next((x for x in QUESTIONS if x["id"] == parts[1]), None) if len(parts) > 1 else None
        if not q:
            return 404, {"detail": "Frage nicht gefunden"}
        if len(parts) == 2 and method == "PUT":
            q.update({k: v for k, v in data.items() if k in q})
            return 200, q
        if len(parts) == 2 and method == "DELETE":
            QUESTIONS.remove(q)
            return 200, {"ok": True}
        if len(parts) >= 3 and parts[2] == "attachments":
            if method == "DELETE":
                q["attachments"] = [a for a in q["attachments"] if a["name"] != parts[3]]
            return 200, q

    if parts == ["config"]:
        if method == "PUT":
            CONFIG.update(data)
        return 200, {"values": CONFIG, "schema": SCHEMA}

    if parts[:1] == ["runs"]:
        if len(parts) == 1 and method == "GET":
            runs = sorted(RUNS.values(), key=lambda r: r["created_at"], reverse=True)
            items = [_summary(r) for r in runs]
            active = next((r["id"] for r in items if r["status"] == "running"), None)
            return 200, {"runs": items, "active": active}
        if len(parts) == 1 and method == "POST":
            if any(r["status"] == "running" for r in RUNS.values()):
                return 409, {"detail": "Es läuft schon ein Testlauf."}
            rid = uuid.uuid4().hex[:12]
            opts = data.get("options") or {}
            RUNS[rid] = _new_run(
                rid,
                data.get("label") or "Testlauf",
                data.get("model") or "?",
                int(opts.get("runs") or CONFIG["runs"]),
                time.time(),
                data.get("note"),
                data.get("question_ids"),
            )
            return 200, {"id": rid}
        run = RUNS.get(parts[1]) if len(parts) > 1 else None
        if not run:
            return 404, {"detail": "Testlauf nicht gefunden"}
        if len(parts) == 2 and method == "GET":
            out = _summary(run)
            out.update(
                options=run["options"],
                setup_snapshot=run["setup_snapshot"],
                setup_changes=run["setup_changes"],
                assessment=run["assessment"],
                results=[_row(r) for r in run["results"]],
            )
            return 200, out
        if len(parts) == 2 and method == "DELETE":
            RUNS.pop(run["id"])
            return 200, {"ok": True}
        action = parts[2] if len(parts) > 2 else ""
        if action == "stop":
            _advance(run)
            run["status"] = "stopped"
            run["finished_at"] = time.time()
            for r in run["results"]:
                if r["status"] == "running":
                    r["status"] = "pending"
            return 200, {"ok": True}
        if action == "resume":
            run["status"] = "done"
            return 200, {"ok": True}
        if action == "grade":
            return 200, {"queued": 0}
        if action == "assessment":
            run["assessment"] = run["assessment"] or "## Gesamtbewertung\n\n(Mock) neu geschrieben."
            return 200, {"assessment": run["assessment"]}
        if action == "results" and len(parts) == 4:
            r = next((x for x in run["results"] if str(x["id"]) == parts[3]), None)
            return (200, _result_detail(run, r)) if r else (404, {"detail": "nicht gefunden"})

    if parts == ["compare"]:
        ids = [i for i in (query.get("ids", [""])[0]).split(",") if i]
        return 200, {"runs": [_compare(RUNS[i]) for i in ids if i in RUNS]}

    if parts[:1] == ["claude"]:
        action = "/".join(parts[1:])
        if action == "status":
            return 200, _claude_status()
        if action == "login":
            CLAUDE["login"] = {
                "state": "waiting_code",
                "url": "https://claude.ai/oauth/authorize?mock",
            }
            return 200, CLAUDE["login"]
        if action == "login/code":
            if data.get("code") == "falsch":
                CLAUDE["login"] = {
                    "state": "failed",
                    "error": "Couldn't log in: That code wasn't accepted. Sign in again.",
                }
                return 200, CLAUDE["login"]
            CLAUDE["login"] = {"state": "done"}
            CLAUDE["saved_login"], CLAUDE["token"] = True, False
            return 200, CLAUDE["login"]
        if action == "login/cancel":
            CLAUDE["login"] = {"state": "cancelled"}
            return 200, {"ok": True}
        if action == "token":
            if method == "PUT":
                CLAUDE["token"] = True
                return 200, {"ok": True}
            CLAUDE["token"] = CLAUDE["saved_login"] = False
            return 200, {"removed": True}
        if action == "cli/check":
            return 200, _releases()
        if action == "cli/update":
            CLAUDE["update"] = {
                "state": "downloading",
                "version": "2.1.337",
                "started": time.time(),
            }
            return 200, _update_state()
        if action == "cli/bundled":
            CLAUDE["cli"] = {"version": "2.1.332", "source": "bundled"}
            CLAUDE["update"] = {"state": "idle"}
            return 200, CLAUDE["cli"]
        if action == "test":
            return 200, {"reply": "OK", "model": data.get("model") or "opus"}

    return 404, {"detail": "unbekannte Modelltest-Route"}


def _releases() -> dict:
    return {"latest": "2.1.337", "stable": "2.1.332", "checked_at": time.time()}


def _update_state() -> dict:
    """A download that takes 12 s."""
    upd = CLAUDE["update"]
    if upd.get("state") != "downloading":
        return upd
    frac = min(1.0, (time.time() - upd["started"]) / 12)
    if frac >= 1:
        CLAUDE["update"] = {"state": "done", "version": upd["version"]}
        CLAUDE["cli"] = {"version": upd["version"], "source": "installed"}
        return CLAUDE["update"]
    return {**upd, "done": int(CLI_SIZE * frac), "total": CLI_SIZE}


def _claude_status() -> dict:
    update = _update_state()
    status: dict = {"loggedIn": False}
    if CLAUDE["token"]:
        status = {"loggedIn": True, "authMethod": "oauth_token", "apiProvider": "firstParty"}
    elif CLAUDE["saved_login"]:
        status = {
            "loggedIn": True,
            "authMethod": "claude.ai",
            "apiProvider": "firstParty",
            "email": "pruefer@example.com",
            "orgName": "Beispiel GmbH",
            "subscriptionType": "max",
            "planTier": "max_5x",
            "loginExpiresAt": "2027-01-06T09:00:00Z",
        }
    saved = int(time.time()) - 86400
    return {
        "cli": True,
        "token": {
            "present": True,
            "source": "eingefügt",
            "saved_at": saved,
            "expires_at": saved + 365 * 86400,
        }
        if CLAUDE["token"]
        else {"present": False},
        "saved_login": CLAUDE["saved_login"],
        "status": status,
        "cli_info": CLAUDE["cli"],
        "releases": _releases(),
        "update": update,
        "login": CLAUDE["login"],
    }
