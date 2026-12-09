"""The question catalog: rows <-> dicts, and the test workbook as import/export format.

The workbook ("Talos_Modelltest_….xlsx") has one sheet per category, "Fragen
Allgemein", "Fragen SQL", "Fragen RAG", "Fragen Skills", "Fragen MCP".
Each starts with a description in row 1, the headers in row 2 (the row whose
column A says "Frage-ID"), a hint row, then one question per row. Columns A..J
are the same on every sheet; the ones after J differ per category (reference
SQL, expected source, expected skill, …) and are kept by their header in
`extra`.

"Setup / Schalter" is free text written for people ("Web an, Deep Research an",
"alles aus", "Anhang: .smoke/sales.csv aus dem Talos-Repo"). `parse_setup`
turns it into the chat switches; `setup_text` writes them back the same way, so
an exported catalog imports again unchanged.
"""

from __future__ import annotations

import hashlib
import io
import os
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from src.constants import BASE_DIR, DATA_DIR

ATTACHMENT_DIR = os.path.join(DATA_DIR, "modeltest", "attachments")

SHEETS = {
    "ALG": "Fragen Allgemein",
    "SQL": "Fragen SQL",
    "RAG": "Fragen RAG",
    "SKL": "Fragen Skills",
    "MCP": "Fragen MCP",
}
# Earlier names of a sheet or column, still read on import, so an older
# workbook imports unchanged.
SHEET_ALIASES = {"MCP": ("Fragen MCP-MAF",)}
HEADER_ALIASES = {
    "Ablauf in MACS / MAF": "Ablauf im aufrufenden Agenten",
    "Modell des MAF-Agenten": "Modell des aufrufenden Agenten",
}
SHEET_DESCRIPTIONS = {
    "ALG": "Allgemeine Fragen von klein bis Deep Research.",
    "SQL": "SQL-Fragen gegen die angebundene Firmendatenbank. Setup: DB-Schalter an.",
    "RAG": "Fragen an die Wissensdatenbank. Setup: Wissen-Schalter an.",
    "SKL": "Skill-Fragen: mit und ohne den passenden Skill.",
    "MCP": "Fragen, die ein externer Agent über den MCP-Server von Talos stellt.",
}
# Columns A..J of every question sheet, in order, and the field each fills.
BASE_COLUMNS = [
    ("Frage-ID", "id"),
    ("Größe", "size"),
    ("Unterkategorie", "subcategory"),
    ("Frage (Prompt, wörtlich)", "prompt"),
    ("Setup / Schalter", "setup_note"),
    ("Folgefrage(n) im selben Chat", "follow_ups"),
    ("Erwartete Tools", "expected_tools"),
    ("Erwartetes Ergebnis / Prüfkriterien", "expected_result"),
    ("Bewertungsart", "grading_type"),
    ("Autor / Status", "author"),
]
# Headers after column J the workbook has for each category, so an empty
# catalog still exports a sheet someone can fill in.
EXTRA_COLUMNS = {
    "SQL": ["Tabellen / Sicht", "Referenz-SQL", "Referenz-Ergebnis", "Toleranz"],
    "RAG": [
        "Fragetyp",
        "Erwartete Quelle(n): Dokument",
        "Abschnitt / Seite / Zeit",
        "Erwartetes Navigations-Tool",
    ],
    "SKL": ["Erwarteter Skill", "Pflichtschritte (Checkliste)", "Erwartetes Ergebnis-Artefakt"],
    "MCP": [
        "Ablauf im aufrufenden Agenten",
        "Erwartete Talos-Tools (optional)",
        "Token-Scope / Header",
        "Modell des aufrufenden Agenten",
    ],
}
FLAG_NAMES = ("rag", "db", "web", "deep_research")
# What each switch is called in the workbook's setup text.
FLAG_WORDS = {"rag": "Wissen", "db": "DB", "web": "Web", "deep_research": "Deep Research"}
# Switches a category needs when its setup cell says nothing.
CATEGORY_DEFAULT_FLAGS = {"SQL": {"db": True}, "RAG": {"rag": True}}

_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,39}$")
FOLLOW_UP_SEPARATOR = " | "


class CatalogError(ValueError):
    """A question that can't be stored as given."""


def clean(value: Any) -> str:
    """Cell text without the non-breaking spaces the workbook is full of."""
    if value is None:
        return ""
    return str(value).replace("\xa0", " ").strip()


def category_of(question_id: str, fallback: str = "ALG") -> str:
    prefix = question_id.split("-", 1)[0].upper()
    return prefix if prefix in SHEETS else fallback


# ── Setup text <-> switches ─────────────────────────────────────────────────


def parse_setup(text: str, category: str = "") -> Tuple[Dict[str, bool], List[str], List[str]]:
    """Switches, attachment paths and remaining notes from a setup cell.

    "alles an" / "alles aus" set every switch; "Web an, Deep Research an" sets
    the named ones; a switch named without "aus" counts as on. Parts that are
    not a switch ("Connector AutoTS an", "Agent-Modus, Shell erlaubt") are
    returned as notes so nothing written there is lost.
    """
    flags = {name: False for name in FLAG_NAMES}
    attachments: List[str] = []
    notes: List[str] = []
    text = clean(text)
    named = False
    for part in re.split(r"[;,\n]+", text):
        part = part.strip()
        if not part:
            continue
        low = part.lower()
        if low.startswith("anhang"):
            path = part.split(":", 1)[1].strip() if ":" in part else ""
            path = re.split(r"\s+aus\s+dem\s+", path, maxsplit=1)[0].strip()
            if path:
                attachments.append(path)
            continue
        if low in ("alles an", "alle an"):
            flags.update({name: True for name in FLAG_NAMES if name != "deep_research"})
            named = True
            continue
        if low in ("alles aus", "alle aus"):
            named = True
            continue
        hit = False
        for name, word in sorted(FLAG_WORDS.items(), key=lambda kv: -len(kv[1])):
            if low == word.lower() or low.startswith(word.lower() + " "):
                rest = low[len(word) :].strip()
                flags[name] = rest not in ("aus", "off")
                hit = named = True
                break
        if not hit:
            notes.append(part)
    if not named:
        flags.update(CATEGORY_DEFAULT_FLAGS.get(category, {}))
    return flags, attachments, notes


def setup_text(
    flags: Dict[str, bool], attachments: Iterable[Dict[str, str]], notes: str = ""
) -> str:
    """The setup cell for a question, in the workbook's own words."""
    on = [FLAG_WORDS[name] + " an" for name in FLAG_NAMES if flags.get(name)]
    parts = on or ["alles aus"]
    parts += ["Anhang: " + a.get("name", "") for a in attachments if a.get("name")]
    if notes:
        parts.append(notes)
    return ", ".join(parts)


# ── Row <-> dict ─────────────────────────────────────────────────────────────


def to_dict(q) -> Dict[str, Any]:
    return {
        "id": q.id,
        "category": q.category,
        "size": q.size or "",
        "subcategory": q.subcategory or "",
        "prompt": q.prompt,
        "follow_ups": list(q.follow_ups or []),
        "flags": {name: bool((q.flags or {}).get(name)) for name in FLAG_NAMES},
        "attachments": [{"name": a.get("name", "")} for a in (q.attachments or [])],
        "setup_note": q.setup_note or "",
        "expected_tools": q.expected_tools or "",
        "expected_result": q.expected_result or "",
        "grading_type": q.grading_type or "",
        "author": q.author or "",
        "extra": dict(q.extra or {}),
        "enabled": bool(q.enabled),
        "sort": q.sort or 0,
    }


def validate(data: Dict[str, Any]) -> Dict[str, Any]:
    """The fields of one question, checked and normalised for storage."""
    qid = clean(data.get("id"))
    if not _ID_RE.match(qid):
        raise CatalogError(f"Ungültige Frage-ID: {qid!r} (Buchstaben, Ziffern, - _ .)")
    prompt = clean(data.get("prompt"))
    if not prompt:
        raise CatalogError(f"{qid}: Die Frage ist leer.")
    category = clean(data.get("category")).upper() or category_of(qid)
    follow = data.get("follow_ups") or []
    if isinstance(follow, str):
        follow = [f for f in re.split(r"\s*\|\s*|\n+", follow)]
    follow = [clean(f) for f in follow if clean(f)]
    flags_in = data.get("flags") or {}
    flags = {name: bool(flags_in.get(name)) for name in FLAG_NAMES}
    extra = {
        clean(k): clean(v) for k, v in (data.get("extra") or {}).items() if clean(k) and clean(v)
    }
    out = {
        "id": qid,
        "category": category[:20],
        "size": clean(data.get("size"))[:40],
        "subcategory": clean(data.get("subcategory"))[:200],
        "prompt": prompt,
        "follow_ups": follow,
        "flags": flags,
        "setup_note": clean(data.get("setup_note")),
        "expected_tools": clean(data.get("expected_tools")),
        "expected_result": clean(data.get("expected_result")),
        "grading_type": clean(data.get("grading_type"))[:40],
        "author": clean(data.get("author"))[:200],
        "extra": extra,
        "enabled": bool(data.get("enabled", True)),
        "sort": int(data.get("sort") or 0),
    }
    if "attachments" in data:
        out["attachments"] = [
            {"name": clean(a.get("name")), "path": a.get("path", "")}
            for a in data.get("attachments") or []
            if clean(a.get("name"))
        ]
    return out


def apply(q, data: Dict[str, Any]) -> None:
    """Copy validated fields onto a row. Attachments only when given: the UI
    sends the stored list back without paths, so keep the paths we have."""
    for key, value in data.items():
        if key == "id":
            continue
        if key == "attachments":
            known = {a.get("name"): a.get("path") for a in (q.attachments or [])}
            value = [
                {"name": a["name"], "path": a.get("path") or known.get(a["name"], "")}
                for a in value
            ]
        setattr(q, key, value)


# ── Attachments ──────────────────────────────────────────────────────────────


def store_attachment(name: str, content: bytes) -> Dict[str, str]:
    """Keep a file for questions to send; returns the catalog entry."""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(name)).strip("._") or "datei"
    os.makedirs(ATTACHMENT_DIR, exist_ok=True)
    digest = hashlib.sha256(content).hexdigest()[:12]
    path = os.path.join(ATTACHMENT_DIR, f"{digest}_{safe}")
    if not os.path.exists(path):
        with open(path, "wb") as f:
            f.write(content)
    return {"name": safe, "path": path}


def resolve_repo_attachment(path: str) -> Optional[Dict[str, str]]:
    """A workbook names test files by their place in the Talos repo
    (".smoke/sales.csv"). Copy such a file into the attachment store."""
    rel = path.replace("\\", "/").lstrip("/")
    full = os.path.realpath(os.path.join(BASE_DIR, rel))
    if not full.startswith(os.path.realpath(BASE_DIR) + os.sep) or not os.path.isfile(full):
        return None
    with open(full, "rb") as f:
        return store_attachment(os.path.basename(full), f.read())


def attachment_path(entry: Dict[str, str]) -> Optional[str]:
    path = entry.get("path") or ""
    if path and os.path.realpath(path).startswith(os.path.realpath(ATTACHMENT_DIR) + os.sep):
        return path if os.path.isfile(path) else None
    return None


def delete_unused_attachments(in_use: Iterable[str]) -> None:
    keep = {os.path.realpath(p) for p in in_use if p}
    if not os.path.isdir(ATTACHMENT_DIR):
        return
    for name in os.listdir(ATTACHMENT_DIR):
        full = os.path.realpath(os.path.join(ATTACHMENT_DIR, name))
        if full not in keep:
            try:
                os.remove(full)
            except OSError:
                pass


# ── Workbook import / export ─────────────────────────────────────────────────


def _header_row(ws) -> Optional[int]:
    for row in range(1, min(ws.max_row, 10) + 1):
        if clean(ws.cell(row, 1).value) == "Frage-ID":
            return row
    return None


def import_workbook(content: bytes) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Questions from the test workbook, plus warnings for what was skipped.

    Only the question sheets are read; results, configurations and formulas
    are left alone. Returns validated dicts ready for `apply`.
    """
    import openpyxl

    # Not data_only: a cell typed as "=(B2-C2)/C2 …" is stored as a formula by Excel and
    # has no cached value; its text is what the question means.
    wb = openpyxl.load_workbook(io.BytesIO(content))
    questions: List[Dict[str, Any]] = []
    warnings: List[str] = []
    seen = set()
    for category, name in SHEETS.items():
        sheet = next(
            (n for n in (name, *SHEET_ALIASES.get(category, ())) if n in wb.sheetnames), None
        )
        if sheet is None:
            continue
        ws = wb[sheet]
        header = _header_row(ws)
        if header is None:
            warnings.append(f"{sheet}: keine Kopfzeile mit „Frage-ID“ gefunden.")
            continue
        headers = [clean(ws.cell(header, c).value) for c in range(1, ws.max_column + 1)]
        headers = [HEADER_ALIASES.get(h, h) for h in headers]
        order = 0
        for row in range(header + 2, ws.max_row + 1):
            values = {h: ws.cell(row, i + 1).value for i, h in enumerate(headers) if h}
            qid = clean(values.get("Frage-ID"))
            prompt = clean(values.get("Frage (Prompt, wörtlich)"))
            if not qid or not prompt:
                continue
            if qid in seen:
                warnings.append(
                    f"{sheet}: {qid} kommt doppelt vor, zweites Vorkommen übersprungen."
                )
                continue
            seen.add(qid)
            setup = clean(values.get("Setup / Schalter"))
            flags, files, notes = parse_setup(setup, category)
            attachments = []
            for path in files:
                stored = resolve_repo_attachment(path)
                if stored:
                    attachments.append(stored)
                else:
                    warnings.append(
                        f"{qid}: Anhang „{path}“ nicht gefunden – bitte in der Frage hochladen."
                    )
            data = {
                field: clean(values.get(title))
                for title, field in BASE_COLUMNS
                if field not in ("id", "prompt", "setup_note")
            }
            base_titles = {title for title, _ in BASE_COLUMNS}
            data.update(
                id=qid,
                category=category,
                prompt=prompt,
                setup_note=", ".join(notes),
                flags=flags,
                attachments=attachments,
                extra={h: clean(v) for h, v in values.items() if h not in base_titles and clean(v)},
                sort=order,
            )
            order += 1
            try:
                questions.append(validate(data))
            except CatalogError as e:
                warnings.append(f"{sheet}: {e}")
    if not questions and not warnings:
        warnings.append("Keine Fragenblätter gefunden (erwartet z. B. „Fragen Allgemein“).")
    return questions, warnings


def export_workbook(questions: List[Dict[str, Any]]) -> bytes:
    """The catalog in the workbook's layout, one sheet per category."""
    import openpyxl
    from openpyxl.styles import Alignment, Font

    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    by_cat: Dict[str, List[Dict[str, Any]]] = {}
    for q in questions:
        by_cat.setdefault(q["category"], []).append(q)
    cats = list(SHEETS) + sorted(c for c in by_cat if c not in SHEETS)
    for cat in cats:
        rows = by_cat.get(cat, [])
        if not rows and cat not in SHEETS:
            continue
        ws = wb.create_sheet(SHEETS.get(cat, f"Fragen {cat}")[:31])
        extras = list(EXTRA_COLUMNS.get(cat, []))
        for q in rows:
            extras += [k for k in q.get("extra", {}) if HEADER_ALIASES.get(k, k) not in extras]
        headers = [title for title, _ in BASE_COLUMNS] + extras
        ws.cell(1, 1, SHEET_DESCRIPTIONS.get(cat, ""))
        for col, title in enumerate(headers, start=1):
            cell = ws.cell(2, col, title)
            cell.font = Font(bold=True)
        for r, q in enumerate(rows, start=4):
            values = {
                "id": q["id"],
                "size": q.get("size", ""),
                "subcategory": q.get("subcategory", ""),
                "prompt": q["prompt"],
                "setup_note": setup_text(
                    q["flags"], q.get("attachments", []), q.get("setup_note", "")
                ),
                "follow_ups": FOLLOW_UP_SEPARATOR.join(q.get("follow_ups", [])),
                "expected_tools": q.get("expected_tools", ""),
                "expected_result": q.get("expected_result", ""),
                "grading_type": q.get("grading_type", ""),
                "author": q.get("author", ""),
            }
            for col, (_, field) in enumerate(BASE_COLUMNS, start=1):
                _text_cell(ws, r, col, values[field])
            extra = {HEADER_ALIASES.get(k, k): v for k, v in q.get("extra", {}).items()}
            for col, title in enumerate(extras, start=len(BASE_COLUMNS) + 1):
                _text_cell(ws, r, col, extra.get(title, ""))
        for col in range(1, len(headers) + 1):
            letter = openpyxl.utils.get_column_letter(col)
            ws.column_dimensions[letter].width = 60 if col in (4, 8) else 22
        for row in ws.iter_rows(min_row=4):
            for cell in row:
                cell.alignment = Alignment(wrap_text=True, vertical="top")
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _text_cell(ws, row: int, col: int, value: Any) -> None:
    """Write text that Excel must not read as a formula ("=(B2-C2)/C2 …")."""
    cell = ws.cell(row, col)
    cell.value = value if value != "" else None
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@"):
        cell.data_type = "s"


__all__ = [
    "ATTACHMENT_DIR",
    "CatalogError",
    "FLAG_NAMES",
    "SHEETS",
    "apply",
    "attachment_path",
    "category_of",
    "delete_unused_attachments",
    "export_workbook",
    "import_workbook",
    "parse_setup",
    "resolve_repo_attachment",
    "setup_text",
    "store_attachment",
    "to_dict",
    "validate",
]
