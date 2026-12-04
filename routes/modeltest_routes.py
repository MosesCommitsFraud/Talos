# routes/modeltest_routes.py
"""Model test suite: catalog, settings, test runs. Admins only.

    /api/admin/model-tests/catalog            questions: list, create, update, delete
    /api/admin/model-tests/catalog/import     the test workbook (.xlsx) in
    /api/admin/model-tests/catalog/export     the catalog as workbook out
    /api/admin/model-tests/catalog/{id}/attachments   files sent with a question
    /api/admin/model-tests/config             time limits and grader options

Test runs and grading are added in their own sections below as they are built.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import Response

from core.middleware import require_admin
from src.modeltest import catalog
from src.modeltest import config as mt_config
from src.modeltest.db import CATEGORIES, ModelTestQuestion, SessionLocal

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
