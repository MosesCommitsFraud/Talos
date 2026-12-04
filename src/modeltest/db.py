"""Tables of the model test suite.

They live outside core/database.py so the feature stays in one place, and are
created here on import: core.database creates its own tables when it is
imported, before this module exists, so its create_all never sees these.

One test run (ModelTestRun) asks every selected question (ModelTestQuestion)
`runs` times; each answer is one ModelTestResult with its chat, metrics and
Claude's grade.
"""

from __future__ import annotations

from sqlalchemy import JSON, Boolean, Column, DateTime, Float, ForeignKey, Integer, String, Text

from core.database import Base, SessionLocal, TimestampMixin, engine, utcnow_naive

# Categories in the order of the test workbook. Free text is allowed too; these
# are only the ones the importer and the UI know by name.
CATEGORIES = ("ALG", "SQL", "RAG", "SKL", "MCP")

RUN_STATES = ("queued", "running", "grading", "done", "failed", "stopped", "interrupted")
RESULT_STATES = ("pending", "running", "answered", "graded", "failed", "skipped")


class ModelTestQuestion(TimestampMixin, Base):
    __tablename__ = "modeltest_questions"

    id = Column(String(40), primary_key=True)  # e.g. "ALG-01"
    category = Column(String(20), nullable=False, index=True)
    size = Column(String(40), nullable=True)  # klein / mittel / groß / sehr groß
    subcategory = Column(String(200), nullable=True)
    prompt = Column(Text, nullable=False)
    follow_ups = Column(JSON, nullable=False, default=list)  # further turns, same chat
    # Chat switches: {"rag": bool, "db": bool, "web": bool, "deep_research": bool}
    flags = Column(JSON, nullable=False, default=dict)
    # Files sent with the first turn: [{"name": "sales.csv", "path": "<stored file>"}]
    attachments = Column(JSON, nullable=False, default=list)
    setup_note = Column(Text, nullable=True)  # the workbook's "Setup / Schalter" as written
    expected_tools = Column(Text, nullable=True)
    expected_result = Column(Text, nullable=True)
    grading_type = Column(String(40), nullable=True)  # prüfbar / Checkliste / subjektiv
    author = Column(String(200), nullable=True)
    # Fields only some categories have, by their workbook header: reference SQL
    # and result, tolerance, expected source document, expected skill, ...
    extra = Column(JSON, nullable=False, default=dict)
    enabled = Column(Boolean, nullable=False, default=True)
    sort = Column(Integer, nullable=False, default=0)


class ModelTestRun(TimestampMixin, Base):
    __tablename__ = "modeltest_runs"

    id = Column(String(40), primary_key=True)
    label = Column(String(80), nullable=False)  # the configuration id, e.g. "K5"
    note = Column(Text, nullable=True)
    endpoint_id = Column(String(40), nullable=False)
    model = Column(String(200), nullable=False)
    runs = Column(Integer, nullable=False, default=3)
    question_ids = Column(JSON, nullable=False, default=list)  # in asking order
    # Time limits and other settings in force for this run (config.py keys)
    options = Column(JSON, nullable=False, default=dict)
    grader_model = Column(String(80), nullable=True)
    status = Column(String(20), nullable=False, default="queued", index=True)
    status_note = Column(Text, nullable=True)  # e.g. why it failed or is paused
    current_question = Column(String(40), nullable=True)
    current_run = Column(Integer, nullable=True)
    # What the answers depend on, taken at the start, and what changed since
    setup_snapshot = Column(JSON, nullable=False, default=dict)
    setup_changes = Column(JSON, nullable=False, default=list)
    assessment = Column(Text, nullable=True)  # Claude's overall verdict, markdown
    grader_paused_until = Column(DateTime, nullable=True)
    started_by = Column(String(200), nullable=True)
    started_at = Column(DateTime, nullable=True)
    finished_at = Column(DateTime, nullable=True)


class ModelTestResult(TimestampMixin, Base):
    __tablename__ = "modeltest_results"

    id = Column(Integer, primary_key=True, autoincrement=True)
    run_id = Column(
        String(40), ForeignKey("modeltest_runs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    question_id = Column(String(40), nullable=False)
    run_no = Column(Integer, nullable=False)  # 1..runs
    session_id = Column(String(80), nullable=True)  # the chat that was asked
    status = Column(String(20), nullable=False, default="pending")
    started_at = Column(DateTime, nullable=True)
    finished_at = Column(DateTime, nullable=True)
    duration_s = Column(Float, nullable=True)
    # Prompt and answer per turn: [{"user": "...", "answer": "...", "stop_reason": ...}]
    turns = Column(JSON, nullable=False, default=list)
    tool_events = Column(JSON, nullable=False, default=list)  # outputs clipped
    metrics = Column(JSON, nullable=False, default=dict)  # the "Gesamt" row of the export
    notes = Column(JSON, nullable=False, default=list)  # stops, timeouts, setup changes
    grade = Column(JSON, nullable=True)  # workbook columns U..AH, by letter
    grade_reason = Column(Text, nullable=True)
    grade_error = Column(Text, nullable=True)
    graded_at = Column(DateTime, nullable=True)


TABLES = [ModelTestQuestion.__table__, ModelTestRun.__table__, ModelTestResult.__table__]


def create_tables(bind=None) -> None:
    Base.metadata.create_all(bind=bind or engine, tables=TABLES)


create_tables()

__all__ = [
    "CATEGORIES",
    "RESULT_STATES",
    "RUN_STATES",
    "ModelTestQuestion",
    "ModelTestResult",
    "ModelTestRun",
    "SessionLocal",
    "create_tables",
    "utcnow_naive",
]
