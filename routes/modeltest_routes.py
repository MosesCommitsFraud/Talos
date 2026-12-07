# routes/modeltest_routes.py
"""Model test suite: catalog, settings, test runs. Admins only.

/api/admin/model-tests/catalog            questions: list, create, update, delete
/api/admin/model-tests/catalog/import     the test workbook (.xlsx) in
/api/admin/model-tests/catalog/export     the catalog as workbook out
/api/admin/model-tests/catalog/{id}/attachments   files sent with a question
/api/admin/model-tests/config             time limits and grader options

/api/admin/model-tests/runs               test runs: start, list
/api/admin/model-tests/runs/{id}          one run with all results (polled while it runs)
/api/admin/model-tests/runs/{id}/results/{rid}   one answer: turns, tool calls, grade
/api/admin/model-tests/runs/{id}/stop|resume     control

/api/admin/model-tests/claude/...         grader sign-in, account, CLI version and update
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import Response

from core.middleware import require_admin
from src.auth_helpers import get_current_user
from src.modeltest import catalog, claude_auth, grader, runner
from src.modeltest import config as mt_config
from src.modeltest.db import (
    CATEGORIES,
    ModelTestQuestion,
    ModelTestResult,
    ModelTestRun,
    SessionLocal,
)

logger = logging.getLogger(__name__)

MAX_WORKBOOK_BYTES = 20 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024


def _ordered(db) -> List[ModelTestQuestion]:
    rows = db.query(ModelTestQuestion).all()
    rank = {c: i for i, c in enumerate(CATEGORIES)}
    return sorted(rows, key=lambda q: (rank.get(q.category, 99), q.category, q.sort, q.id))


def setup_modeltest_routes():
    router = APIRouter(prefix="/api/admin/model-tests", tags=["model-tests"])

    # ── Catalog ────────────────────────────────────────────────────────────

    @router.get("/catalog")
    def list_questions(request: Request):
        require_admin(request)
        with SessionLocal() as db:
            return {
                "questions": [catalog.to_dict(q) for q in _ordered(db)],
                "categories": list(CATEGORIES),
            }

    @router.post("/catalog")
    def create_question(request: Request, body: Dict[str, Any]):
        require_admin(request)
        data = _validated(body)
        with SessionLocal() as db:
            if db.get(ModelTestQuestion, data["id"]):
                raise HTTPException(409, f"Die Frage {data['id']} gibt es schon.")
            if "sort" not in body:
                data["sort"] = 1 + max(
                    (
                        q.sort
                        for q in db.query(ModelTestQuestion).filter_by(category=data["category"])
                    ),
                    default=-1,
                )
            q = ModelTestQuestion(id=data["id"], attachments=[])
            catalog.apply(q, data)
            db.add(q)
            db.commit()
            return catalog.to_dict(q)

    @router.put("/catalog/{question_id}")
    def update_question(request: Request, question_id: str, body: Dict[str, Any]):
        require_admin(request)
        data = _validated({**body, "id": body.get("id") or question_id})
        with SessionLocal() as db:
            q = db.get(ModelTestQuestion, question_id)
            if not q:
                raise HTTPException(404, "Frage nicht gefunden.")
            if data["id"] != question_id:
                if db.get(ModelTestQuestion, data["id"]):
                    raise HTTPException(409, f"Die Frage {data['id']} gibt es schon.")
                renamed = ModelTestQuestion(id=data["id"], attachments=list(q.attachments or []))
                catalog.apply(renamed, {**catalog.validate(catalog.to_dict(q)), **data})
                db.delete(q)
                db.add(renamed)
                q = renamed
            else:
                catalog.apply(q, data)
            db.commit()
            return catalog.to_dict(q)

    @router.delete("/catalog/{question_id}")
    def delete_question(request: Request, question_id: str):
        require_admin(request)
        with SessionLocal() as db:
            q = db.get(ModelTestQuestion, question_id)
            if not q:
                raise HTTPException(404, "Frage nicht gefunden.")
            db.delete(q)
            db.commit()
            _prune_attachments(db)
        return {"ok": True}

    @router.post("/catalog/import")
    async def import_catalog(
        request: Request, file: UploadFile = File(...), replace: Optional[bool] = False
    ):
        """Read the question sheets of the test workbook. Existing questions with
        the same id are updated; with `replace`, questions not in the file go."""
        require_admin(request)
        content = await file.read(MAX_WORKBOOK_BYTES + 1)
        if len(content) > MAX_WORKBOOK_BYTES:
            raise HTTPException(413, "Die Datei ist größer als 20 MB.")
        try:
            questions, warnings = catalog.import_workbook(content)
        except Exception as e:
            logger.info("model test catalog import failed: %r", e)
            raise HTTPException(400, "Die Datei ist keine lesbare Excel-Mappe (.xlsx).")
        created = updated = removed = 0
        with SessionLocal() as db:
            ids = {q["id"] for q in questions}
            for data in questions:
                q = db.get(ModelTestQuestion, data["id"])
                if q is None:
                    q = ModelTestQuestion(id=data["id"], attachments=[])
                    db.add(q)
                    created += 1
                else:
                    updated += 1
                    if not data.get("attachments"):
                        data.pop("attachments", None)  # keep files uploaded in Talos
                catalog.apply(q, data)
            if replace:
                for q in db.query(ModelTestQuestion).all():
                    if q.id not in ids:
                        db.delete(q)
                        removed += 1
            db.commit()
            _prune_attachments(db)
        return {"created": created, "updated": updated, "removed": removed, "warnings": warnings}

    @router.get("/catalog/export")
    def export_catalog(request: Request):
        require_admin(request)
        with SessionLocal() as db:
            data = catalog.export_workbook([catalog.to_dict(q) for q in _ordered(db)])
        return Response(
            data,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": 'attachment; filename="Modelltest_Katalog.xlsx"'},
        )

    @router.post("/catalog/{question_id}/attachments")
    async def add_attachment(request: Request, question_id: str, file: UploadFile = File(...)):
        require_admin(request)
        content = await file.read(MAX_ATTACHMENT_BYTES + 1)
        if len(content) > MAX_ATTACHMENT_BYTES:
            raise HTTPException(413, "Der Anhang ist größer als 50 MB.")
        with SessionLocal() as db:
            q = db.get(ModelTestQuestion, question_id)
            if not q:
                raise HTTPException(404, "Frage nicht gefunden.")
            entry = catalog.store_attachment(file.filename or "datei", content)
            files = [a for a in (q.attachments or []) if a.get("name") != entry["name"]]
            q.attachments = files + [entry]
            db.commit()
            return catalog.to_dict(q)

    @router.delete("/catalog/{question_id}/attachments/{name}")
    def remove_attachment(request: Request, question_id: str, name: str):
        require_admin(request)
        with SessionLocal() as db:
            q = db.get(ModelTestQuestion, question_id)
            if not q:
                raise HTTPException(404, "Frage nicht gefunden.")
            q.attachments = [a for a in (q.attachments or []) if a.get("name") != name]
            db.commit()
            _prune_attachments(db)
            return catalog.to_dict(q)

    # ── Settings ───────────────────────────────────────────────────────────

    @router.get("/config")
    def get_config(request: Request):
        require_admin(request)
        return {"values": mt_config.load(), "schema": mt_config.describe()}

    @router.put("/config")
    def put_config(request: Request, body: Dict[str, Any]):
        require_admin(request)
        try:
            return {"values": mt_config.save(body), "schema": mt_config.describe()}
        except ValueError as e:
            raise HTTPException(400, str(e))

    # ── Test runs ──────────────────────────────────────────────────────────

    @router.get("/runs")
    def list_runs(request: Request):
        require_admin(request)
        with SessionLocal() as db:
            runs = db.query(ModelTestRun).order_by(ModelTestRun.created_at.desc()).all()
            counts = _result_counts(db)
            return {
                "runs": [_run_summary(r, counts.get(r.id, {})) for r in runs],
                "active": runner.active_run(),
            }

    @router.post("/runs")
    def start_run(request: Request, body: Dict[str, Any]):
        require_admin(request)
        if runner.active_run():
            raise HTTPException(409, "Es läuft schon ein Test. Erst stoppen oder abwarten.")
        endpoint_id = str(body.get("endpoint_id") or "").strip()
        model = str(body.get("model") or "").strip()
        if not endpoint_id or not model:
            raise HTTPException(400, "Endpoint und Modell wählen.")
        ids = body.get("question_ids")
        with SessionLocal() as db:
            if not ids:
                ids = [q.id for q in _ordered(db) if q.enabled]
        try:
            run_id = runner.create_run(
                label=str(body.get("label") or ""),
                endpoint_id=endpoint_id,
                model=model,
                question_ids=list(ids),
                options=dict(body.get("options") or {}),
                note=str(body.get("note") or ""),
                started_by=get_current_user(request) or "",
            )
        except ValueError as e:
            raise HTTPException(400, str(e))
        try:
            runner.start(run_id)
        except RuntimeError as e:
            # Don't leave a run that looks live but has nothing working on it.
            runner.mark_failed_start(run_id, str(e))
            raise HTTPException(409, str(e))
        return {"id": run_id}

    @router.get("/runs/{run_id}")
    def get_run(request: Request, run_id: str):
        require_admin(request)
        with SessionLocal() as db:
            run = db.get(ModelTestRun, run_id)
            if not run:
                raise HTTPException(404, "Testlauf nicht gefunden.")
            results = (
                db.query(ModelTestResult)
                .filter_by(run_id=run_id)
                .order_by(ModelTestResult.run_no, ModelTestResult.id)
                .all()
            )
            counts = _result_counts(db).get(run_id, {})
            return {
                **_run_summary(run, counts),
                "options": run.options,
                "setup_snapshot": run.setup_snapshot,
                "setup_changes": run.setup_changes,
                "assessment": run.assessment,
                "results": [_result_row(r) for r in results],
            }

    @router.get("/runs/{run_id}/results/{result_id}")
    def get_result(request: Request, run_id: str, result_id: int):
        require_admin(request)
        with SessionLocal() as db:
            r = db.get(ModelTestResult, result_id)
            if not r or r.run_id != run_id:
                raise HTTPException(404, "Ergebnis nicht gefunden.")
            q = db.get(ModelTestQuestion, r.question_id)
            return {
                **_result_row(r),
                "turns": r.turns,
                "tool_events": r.tool_events,
                "metrics": r.metrics,
                "grade_reason": r.grade_reason,
                "question": catalog.to_dict(q) if q else None,
            }

    @router.post("/runs/{run_id}/stop")
    async def stop_run(request: Request, run_id: str):
        require_admin(request)
        if not await runner.stop(run_id):
            raise HTTPException(409, "Dieser Test läuft gerade nicht.")
        return {"ok": True}

    @router.post("/runs/{run_id}/resume")
    def resume_run(request: Request, run_id: str):
        require_admin(request)
        with SessionLocal() as db:
            run = db.get(ModelTestRun, run_id)
            if not run:
                raise HTTPException(404, "Testlauf nicht gefunden.")
            if run.status not in ("stopped", "failed", "interrupted"):
                raise HTTPException(
                    409, "Nur gestoppte oder abgebrochene Tests lassen sich fortsetzen."
                )
            for r in db.query(ModelTestResult).filter_by(run_id=run_id, status="skipped"):
                r.status = "pending"
            db.commit()
        try:
            runner.start(run_id)
        except RuntimeError as e:
            raise HTTPException(409, str(e))
        return {"ok": True}

    @router.delete("/runs/{run_id}")
    def delete_run(request: Request, run_id: str):
        """Remove a test run and its results. The test chats stay with the
        technical user."""
        require_admin(request)
        if runner.active_run() == run_id:
            raise HTTPException(409, "Ein laufender Test lässt sich nicht löschen. Erst stoppen.")
        with SessionLocal() as db:
            run = db.get(ModelTestRun, run_id)
            if not run:
                raise HTTPException(404, "Testlauf nicht gefunden.")
            db.query(ModelTestResult).filter_by(run_id=run_id).delete()
            db.delete(run)
            db.commit()
        return {"ok": True}

    @router.post("/runs/{run_id}/grade")
    async def grade_run(request: Request, run_id: str, body: Optional[Dict[str, Any]] = None):
        """Grade answers that have no grade yet (e.g. after signing in), or with
        `all` every answer again."""
        require_admin(request)
        with SessionLocal() as db:
            if not db.get(ModelTestRun, run_id):
                raise HTTPException(404, "Testlauf nicht gefunden.")
        count = await grader.regrade(run_id, include_graded=bool((body or {}).get("all")))
        return {"queued": count}

    @router.post("/runs/{run_id}/assessment")
    async def rewrite_assessment(request: Request, run_id: str):
        require_admin(request)
        with SessionLocal() as db:
            run = db.get(ModelTestRun, run_id)
            if not run:
                raise HTTPException(404, "Testlauf nicht gefunden.")
        try:
            text = await grader.write_assessment(run_id)
        except (grader.GraderError, grader.UsageLimited) as e:
            raise HTTPException(503, str(e))
        return {"assessment": text}

    @router.get("/runs/{run_id}/export")
    def export_run(request: Request, run_id: str, format: str = "xlsx"):
        require_admin(request)
        from src.modeltest import export

        with SessionLocal() as db:
            run = db.get(ModelTestRun, run_id)
            if not run:
                raise HTTPException(404, "Testlauf nicht gefunden.")
            if format == "csv":
                body = export.csv_text(db, run_id).encode("utf-8-sig")
                media, ext = "text/csv; charset=utf-8", "csv"
            else:
                body = export.workbook(db, run_id)
                media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                ext = "xlsx"
            name = export.filename(run, ext)
        return Response(
            body,
            media_type=media,
            headers={"Content-Disposition": f'attachment; filename="{name}"'},
        )

    @router.get("/compare")
    def compare_runs(request: Request, ids: str = ""):
        """Figures per category and the score per question, for several runs."""
        require_admin(request)
        from src.modeltest import stats

        wanted = [i for i in ids.split(",") if i][:12]
        with SessionLocal() as db:
            cats = {q.id: q.category for q in db.query(ModelTestQuestion).all()}
            out = []
            for run_id in wanted:
                run = db.get(ModelTestRun, run_id)
                if not run:
                    continue
                rows = [
                    {
                        "question_id": r.question_id,
                        "status": r.status,
                        "grade": r.grade,
                        "metrics": r.metrics,
                    }
                    for r in db.query(ModelTestResult).filter_by(run_id=run_id)
                ]
                per_q: Dict[str, List[float]] = {}
                for x in rows:
                    score = (x.get("grade") or {}).get("score")
                    if score is not None:
                        per_q.setdefault(x["question_id"], []).append(float(score))
                out.append(
                    {
                        **_run_summary(run, _result_counts(db).get(run_id, {})),
                        "stats": stats.summarize(rows, cats),
                        "score_per_question": {
                            k: round(sum(v) / len(v), 2) for k, v in per_q.items()
                        },
                    }
                )
        return {"runs": out}

    # ── Claude sign-in for the grader ──────────────────────────────────────

    @router.get("/claude/status")
    async def claude_status(request: Request):
        require_admin(request)
        return {**(await claude_auth.auth_status()), "login": claude_auth.login_state()}

    @router.post("/claude/login")
    async def claude_login(request: Request):
        require_admin(request)
        try:
            return await asyncio.to_thread(claude_auth.start_login)
        except RuntimeError as e:
            raise HTTPException(400, str(e))

    @router.post("/claude/login/code")
    async def claude_login_code(request: Request, body: Dict[str, Any]):
        require_admin(request)
        try:
            return await asyncio.to_thread(claude_auth.submit_code, str(body.get("code") or ""))
        except (RuntimeError, ValueError) as e:
            raise HTTPException(400, str(e))

    @router.post("/claude/login/cancel")
    def claude_login_cancel(request: Request):
        require_admin(request)
        claude_auth.cancel_login()
        return {"ok": True}

    @router.put("/claude/token")
    def claude_set_token(request: Request, body: Dict[str, Any]):
        require_admin(request)
        try:
            claude_auth.set_token(str(body.get("token") or ""))
        except ValueError as e:
            raise HTTPException(400, str(e))
        return {"ok": True}

    @router.delete("/claude/token")
    async def claude_logout(request: Request):
        require_admin(request)
        await asyncio.to_thread(claude_auth.logout)
        return {"removed": True}

    @router.post("/claude/cli/check")
    async def claude_cli_check(request: Request):
        require_admin(request)
        return await asyncio.to_thread(claude_auth.check_releases, True)

    @router.post("/claude/cli/update")
    def claude_cli_update(request: Request, body: Optional[Dict[str, Any]] = None):
        require_admin(request)
        try:
            return claude_auth.start_update(str((body or {}).get("version") or "latest"))
        except (RuntimeError, ValueError) as e:
            raise HTTPException(400, str(e))

    @router.post("/claude/cli/bundled")
    async def claude_cli_bundled(request: Request):
        require_admin(request)
        try:
            return await asyncio.to_thread(claude_auth.use_bundled)
        except RuntimeError as e:
            raise HTTPException(400, str(e))

    @router.post("/claude/test")
    async def claude_test(request: Request, body: Optional[Dict[str, Any]] = None):
        require_admin(request)
        model = str((body or {}).get("model") or mt_config.load()["grader_model"])
        try:
            reply = await grader.test_connection(model)
        except grader.UsageLimited as e:
            raise HTTPException(429, str(e))
        except Exception as e:
            raise HTTPException(503, f"Claude antwortet nicht: {e}"[:400])
        return {"reply": reply, "model": model}

    return router


def _validated(body: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return catalog.validate(body)
    except catalog.CatalogError as e:
        raise HTTPException(400, str(e))


def _prune_attachments(db) -> None:
    """Delete stored files no question refers to any more."""
    paths = [
        a.get("path", "") for q in db.query(ModelTestQuestion).all() for a in (q.attachments or [])
    ]
    catalog.delete_unused_attachments(paths)


def _iso(dt) -> Optional[str]:
    return dt.isoformat(timespec="seconds") + "Z" if dt else None


def _result_counts(db) -> Dict[str, Dict[str, int]]:
    out: Dict[str, Dict[str, int]] = {}
    for run_id, status in db.query(ModelTestResult.run_id, ModelTestResult.status):
        bucket = out.setdefault(run_id, {})
        bucket[status] = bucket.get(status, 0) + 1
    return out


def _run_summary(run: ModelTestRun, counts: Dict[str, int]) -> Dict[str, Any]:
    total = sum(counts.values())
    return {
        "id": run.id,
        "label": run.label,
        "note": run.note,
        "endpoint_id": run.endpoint_id,
        "model": run.model,
        "runs": run.runs,
        "questions": len(run.question_ids or []),
        "status": run.status,
        "status_note": run.status_note,
        "current_question": run.current_question,
        "current_run": run.current_run,
        "grader_model": run.grader_model,
        "grader_paused_until": _iso(run.grader_paused_until),
        "started_by": run.started_by,
        "created_at": _iso(run.created_at),
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "progress": {
            "total": total,
            "asked": total - counts.get("pending", 0) - counts.get("running", 0),
            "graded": counts.get("graded", 0),
            "failed": counts.get("failed", 0),
            "skipped": counts.get("skipped", 0),
        },
        "has_assessment": bool(run.assessment),
    }


def _result_row(r: ModelTestResult) -> Dict[str, Any]:
    m = r.metrics or {}
    return {
        "id": r.id,
        "question_id": r.question_id,
        "run_no": r.run_no,
        "status": r.status,
        "session_id": r.session_id,
        "started_at": _iso(r.started_at),
        "finished_at": _iso(r.finished_at),
        "duration_s": r.duration_s,
        "metrics": {
            k: m.get(k)
            for k in (
                "TTFT [s]",
                "Antwortzeit [s]",
                "Ausgabe-Tokens",
                "Tokens/s",
                "Runden",
                "Tool-Calls",
                "Fehlerhafte Tool-Calls",
                "Sub-Agenten",
            )
        },
        "notes": r.notes or [],
        "grade": r.grade,
        "grade_error": r.grade_error,
    }
