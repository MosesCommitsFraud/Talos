import logging
import os
import sqlite3
from datetime import datetime, timezone

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    create_engine,
    event,
    func,
    text,
)
from sqlalchemy.engine import Engine
from sqlalchemy.ext.declarative import declarative_base, declared_attr
from sqlalchemy.orm import backref, relationship, sessionmaker
from sqlalchemy.types import TypeDecorator

logger = logging.getLogger(__name__)

# Create base class for declarative models
Base = declarative_base()


def utcnow_naive() -> datetime:
    """Return naive UTC for existing DateTime columns."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class TimestampMixin:
    """Mixin that adds timestamp fields to models"""

    @declared_attr
    def created_at(cls):
        return Column(DateTime, default=utcnow_naive, nullable=False)

    @declared_attr
    def updated_at(cls):
        return Column(DateTime, default=utcnow_naive, onupdate=utcnow_naive, nullable=False)


# Get database URL from environment, default to SQLite
DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./data/app.db")

# Create engine
engine = create_engine(
    DATABASE_URL, connect_args={"check_same_thread": False} if "sqlite" in DATABASE_URL else {}
)

# Create session factory
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


# Listening on the Engine class ensures this listener fires for all Engine
# instances created within the process, not just the primary application engine.
# The isinstance(sqlite3.Connection) check ensures that this PRAGMA foreign_keys=ON
# configuration remains a no-op when using non-SQLite database backends.
@event.listens_for(Engine, "connect")
def set_sqlite_pragma(dbapi_connection, connection_record):
    if isinstance(dbapi_connection, sqlite3.Connection):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


@event.listens_for(engine, "connect")
def set_app_db_pragmas(dbapi_connection, connection_record):
    """Let readers and one writer of the app database work side by side.

    In SQLite's default mode a commit locks out every reader, so one user's
    answer being saved stalls everybody else's page. WAL removes that, and with
    it `synchronous=NORMAL` is safe against a crash of the app (only a power cut
    can lose the last commits, never corrupt the file). Registered on this
    engine only: databases users connect must not be switched.
    SQLITE_JOURNAL_MODE=DELETE turns it off, for a data directory on a network
    share, where WAL does not work.
    """
    if not isinstance(dbapi_connection, sqlite3.Connection):
        return
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA busy_timeout=10000")
        mode = os.getenv("SQLITE_JOURNAL_MODE", "WAL").upper()
        if mode not in ("WAL", "DELETE", "TRUNCATE", "PERSIST"):
            mode = "WAL"
        row = cursor.execute(f"PRAGMA journal_mode={mode}").fetchone()
        if row and str(row[0]).lower() == "wal":
            cursor.execute("PRAGMA synchronous=NORMAL")
    except sqlite3.Error as e:
        logger.warning("SQLite journal mode not changed: %s", e)
    finally:
        cursor.close()


class EncryptedText(TypeDecorator):
    """Text column transparently encrypted at rest via src.secret_storage.

    Writes are Fernet-encrypted (`enc:` prefix); reads decrypt back to
    plaintext, so all consumers use the column normally. Legacy plaintext
    rows pass through unchanged until their next write (a startup migration
    encrypts them). Protects the SQLite file at rest (stolen backup / leaked
    image), not a live process that can read the key.
    """

    impl = Text
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        from src.secret_storage import encrypt

        return encrypt(value)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        from src.secret_storage import decrypt

        return decrypt(value)


class Session(TimestampMixin, Base):
    """
    SQLAlchemy model for Session table.
    Represents a chat session with its configuration and metadata.
    """

    __tablename__ = "sessions"

    # Primary key
    id = Column(String, primary_key=True, index=True)

    # Session metadata
    name = Column(String, nullable=False)
    endpoint_url = Column(String, nullable=False)
    model = Column(String, nullable=False)
    owner = Column(String, nullable=True, index=True)  # username; null = legacy/shared

    # Configuration flags
    rag = Column(Boolean, default=False)
    archived = Column(Boolean, default=False)

    # Organization
    folder = Column(String, nullable=True, default=None)
    # A sidebar section: a plain label grouping chats, like `folder` but with no
    # project page behind it.
    section = Column(String, nullable=True, default=None)
    # Marked unread by the user; cleared when the chat is opened.
    unread = Column(Boolean, default=False)
    # The chat this one was forked from. A plain id, no foreign key: the fork
    # outlives its source and just stops being nested under it in the sidebar.
    forked_from = Column(String, nullable=True, default=None)
    # The project this chat belongs to (src/projects.py). A plain id, no foreign
    # key: deleting a project hands its chats back explicitly.
    project_id = Column(String, nullable=True, default=None, index=True)
    # Whether this chat's private workspace has reached the project's shared one.
    # False while the sandbox still has to copy it (it may be down when a chat
    # moves in), and the boot task retries.
    workspace_merged = Column(Boolean, default=True)

    # Headers stored as JSON
    headers = Column(JSON, default=dict)

    # Timestamps are provided by TimestampMixin
    last_accessed = Column(DateTime, default=func.now(), onupdate=func.now())
    # Timestamp of the last actual MESSAGE in this session. Set explicitly
    # only when a message is persisted (NOT onupdate) — so it's a clean
    # "last conversation" signal, immune to renames / model swaps / merely
    # opening the chat (all of which bump updated_at and last_accessed).
    # The "Last active" sort uses this.
    last_message_at = Column(DateTime, nullable=True, default=None)

    # Indexes - optimized composites
    __table_args__ = (
        Index("ix_sessions_active", "archived", "last_accessed"),
        Index("ix_sessions_search", "name", "archived"),
    )

    # Properties
    is_important = Column(Boolean, default=False)
    message_count = Column(Integer, default=0)
    total_input_tokens = Column(Integer, default=0)
    total_output_tokens = Column(Integer, default=0)
    mode = Column(String, nullable=True)  # 'agent', 'chat', or 'research'
    crew_member_id = Column(String, nullable=True)  # links to crew_members.id

    # Relationship to chat messages
    messages = relationship(
        "ChatMessage",
        back_populates="session",
        cascade="all, delete-orphan",
        order_by="ChatMessage.timestamp, ChatMessage.id",
    )

    @property
    def is_active(self):
        """Check if session is active (not archived)"""
        return not self.archived

    def to_dict(self):
        """Convert session to dictionary for JSON serialization"""
        return {
            "id": self.id,
            "name": self.name,
            "model": self.model,
            "endpoint_url": self.endpoint_url,
            "rag": self.rag,
            "archived": self.archived,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "updated_at": self.updated_at.isoformat() if self.updated_at else None,
            "last_accessed": self.last_accessed.isoformat() if self.last_accessed else None,
            "last_message_at": self.last_message_at.isoformat() if self.last_message_at else None,
            "message_count": self.message_count,
            "is_important": self.is_important,
            "folder": self.folder,
            "section": self.section,
            "unread": bool(self.unread),
            "forked_from": self.forked_from,
            "project_id": self.project_id,
            "total_input_tokens": self.total_input_tokens or 0,
            "total_output_tokens": self.total_output_tokens or 0,
            "crew_member_id": self.crew_member_id,
        }


class Project(TimestampMixin, Base):
    """A shared place for chats: its members see all of them, and every chat in it
    works in one sandbox workspace and with one memory. See src/projects.py."""

    __tablename__ = "projects"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=False, default="")
    # The creator, who alone manages the members and the project itself.
    owner = Column(String, nullable=True, index=True)


class ProjectMember(Base):
    """Someone the creator added. The creator has no row: `Project.owner` says so."""

    __tablename__ = "project_members"

    project_id = Column(String, ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True)
    username = Column(String, primary_key=True, index=True)
    added_at = Column(DateTime, default=utcnow_naive)


class ChatMessage(Base):
    """
    SQLAlchemy model for ChatMessage table.
    Represents individual chat messages within a session.
    """

    __tablename__ = "chat_messages"

    # Primary key - using String to support UUIDs
    id = Column(String, primary_key=True, index=True)

    # Foreign key to Session
    session_id = Column(
        String, ForeignKey("sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )

    # Message content
    role = Column(String, nullable=False)
    content = Column(Text, nullable=False)
    meta_data = Column("metadata", Text, nullable=True)  # JSON string for metrics etc.

    # Timestamp
    timestamp = Column(DateTime, default=utcnow_naive)

    # Relationship to Session
    session = relationship("Session", back_populates="messages")

    # Indexes - optimized composite
    __table_args__ = (
        Index(
            "ix_messages_session_time", "session_id", "timestamp"
        ),  # Composite for efficient message retrieval
    )


class UsageEvent(Base):
    """One row per completed turn, plus one per tool call inside it.

    Tool usage used to be readable only by deserializing `chat_messages.metadata`
    — a JSON blob that also carries every tool's full output. Aggregating that
    per user meant reading the whole corpus, so this table exists purely so the
    admin usage view can answer "who used what" with an indexed query.

    Deliberately NOT FK'd to sessions: deleting a chat (or a user's storage)
    must not silently rewrite the usage history the admin view reports on.

    Privacy: tool NAMES and counts only. `detail` is populated for a small
    whitelist of tools whose argument is a library identifier (skill names) —
    never for `web_search` and friends, whose arguments are user content.
    """

    __tablename__ = "usage_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    # Naive UTC, matching ChatMessage.timestamp — the API shifts to local time.
    ts = Column(DateTime, default=utcnow_naive, nullable=False, index=True)
    owner = Column(String, nullable=True, index=True)  # username; null = legacy/shared
    session_id = Column(String, nullable=True, index=True)

    kind = Column(String, nullable=False)  # "turn" | "tool"

    # Turn rows -------------------------------------------------------------
    model = Column(String, nullable=True)
    # Knowledge mode derived from the request's use_rag/use_db flags:
    # chat | knowledge | sql | full. Null on rows recovered by the backfill —
    # the flags were never persisted before this table existed.
    mode = Column(String, nullable=True)
    session_mode = Column(String, nullable=True)  # sessions.mode: agent|chat|research
    input_tokens = Column(Integer, default=0)
    output_tokens = Column(Integer, default=0)
    duration_ms = Column(Integer, nullable=True)
    rounds = Column(Integer, nullable=True)  # agent rounds in this turn

    # Tool rows -------------------------------------------------------------
    tool = Column(String, nullable=True, index=True)
    ok = Column(Boolean, nullable=True)  # False when the tool reported a failure
    detail = Column(String, nullable=True)  # whitelisted identifier (skill name)

    __table_args__ = (
        # The two access patterns: one user's timeline, and everyone's timeline
        # for the deployment-wide comparison.
        Index("ix_usage_owner_ts", "owner", "ts"),
        Index("ix_usage_kind_ts", "kind", "ts"),
    )


class UsageDaily(Base):
    """Per-user daily rollup, written when raw `usage_events` age out.

    Retention keeps raw rows for a window (so the tool/skill breakdown stays
    exact and recent), then folds anything older into one row per user per day.
    The API reads raw rows for the recent window and these for everything
    before it, so long-range charts survive without unbounded row growth.
    """

    __tablename__ = "usage_daily"

    id = Column(Integer, primary_key=True, autoincrement=True)
    day = Column(Date, nullable=False, index=True)
    owner = Column(String, nullable=True, index=True)

    turns = Column(Integer, default=0)
    tool_calls = Column(Integer, default=0)
    input_tokens = Column(Integer, default=0)
    output_tokens = Column(Integer, default=0)
    sessions = Column(Integer, default=0)
    # {"web_search": 12, ...} and {"full": 8, "sql": 1, ...} — the breakdowns
    # the detail view charts, kept in aggregate form.
    tools = Column(JSON, default=dict)
    modes = Column(JSON, default=dict)

    __table_args__ = (Index("ix_usage_daily_unique", "owner", "day", unique=True),)


class Document(TimestampMixin, Base):
    """Living document that the AI can create and edit in-place."""

    __tablename__ = "documents"

    id = Column(String, primary_key=True, index=True)
    session_id = Column(
        String, ForeignKey("sessions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    title = Column(String, nullable=False, default="Untitled")
    language = Column(String, nullable=True)  # "python", "markdown", "text", etc.
    current_content = Column(Text, nullable=False, default="")
    version_count = Column(Integer, default=1)
    is_active = Column(Boolean, default=True)
    # Soft-archive: hidden from the Library's Documents list/search/Tidy until
    # restored. Distinct from is_active (which tracks "open in a session").
    archived = Column(Boolean, default=False)
    # Owner of this document. Documents used to derive ownership from their
    # linked chat session, but a session can be deleted (session_id → NULL via
    # SET NULL), orphaning the doc and making it vanish from the owner's
    # Library + search. Owning the row directly is robust against that.
    owner = Column(String, nullable=True, index=True)
    tidy_verdict = Column(String, nullable=True)  # "keep", "junk", or None (not yet reviewed)
    # Provenance: if this document was created by opening an email attachment,
    # these point back to the source email so the "Sign and reply" flow can
    # thread a response on the original conversation.
    source_email_uid = Column(String, nullable=True)
    source_email_folder = Column(String, nullable=True)
    source_email_account_id = Column(String, nullable=True)
    source_email_message_id = Column(String, nullable=True, index=True)

    session = relationship("Session", backref=backref("documents", cascade="save-update, merge"))
    versions = relationship(
        "DocumentVersion",
        back_populates="document",
        cascade="all, delete-orphan",
        order_by="DocumentVersion.version_number",
    )


class DocumentVersion(Base):
    """Immutable snapshot of a document at a point in time."""

    __tablename__ = "document_versions"

    id = Column(String, primary_key=True, index=True)
    document_id = Column(
        String, ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    version_number = Column(Integer, nullable=False)
    content = Column(Text, nullable=False)
    summary = Column(String, nullable=True)  # Edit description
    source = Column(String, default="ai")  # "ai" or "user"
    created_at = Column(DateTime, default=utcnow_naive)

    document = relationship("Document", back_populates="versions")


class GalleryAlbum(TimestampMixin, Base):
    """A photo album/folder."""

    __tablename__ = "gallery_albums"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)
    description = Column(Text, default="")
    cover_id = Column(String, nullable=True)  # GalleryImage.id for cover photo
    owner = Column(String, nullable=True, index=True)

    images = relationship("GalleryImage", back_populates="album")


class GalleryImage(TimestampMixin, Base):
    """Stores metadata for photos and AI-generated images."""

    __tablename__ = "gallery_images"

    id = Column(String, primary_key=True, index=True)
    filename = Column(String, nullable=False, unique=True)
    prompt = Column(Text, nullable=False, default="")
    model = Column(String, nullable=True)
    size = Column(String, nullable=True)
    quality = Column(String, nullable=True)
    tags = Column(String, nullable=True, default="")
    ai_tags = Column(Text, nullable=True, default="")  # AI-generated tags (comma-separated)
    session_id = Column(
        String, ForeignKey("sessions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    album_id = Column(
        String, ForeignKey("gallery_albums.id", ondelete="SET NULL"), nullable=True, index=True
    )
    owner = Column(String, nullable=True, index=True)
    is_active = Column(Boolean, default=True)
    favorite = Column(Boolean, default=False)

    # File integrity
    file_hash = Column(String(64), nullable=True, index=True)  # SHA-256

    # EXIF / photo metadata
    taken_at = Column(DateTime, nullable=True, index=True)  # EXIF DateTimeOriginal
    camera_make = Column(String, nullable=True)
    camera_model = Column(String, nullable=True)
    gps_lat = Column(String, nullable=True)  # stored as string for precision
    gps_lng = Column(String, nullable=True)
    width = Column(Integer, nullable=True)
    height = Column(Integer, nullable=True)
    file_size = Column(Integer, nullable=True)  # bytes

    session = relationship("Session", backref=backref("gallery_images"))
    album = relationship("GalleryAlbum", back_populates="images")

    __table_args__ = (
        Index("ix_gallery_images_tags", "tags"),
        Index("ix_gallery_images_model", "model"),
        Index("ix_gallery_images_active", "is_active", "created_at"),
    )


class ArtifactMeta(TimestampMixin, Base):
    """Per-user state the Artifacts page keeps about one artifact: whether it is
    pinned, and a display name for artifacts whose real name cannot change
    (a generated image's filename is its storage key).

    Artifacts come from three places (documents, generated images, sandbox
    workspace files), none of which can carry the flag themselves, so the row
    is keyed by `artifact_key`: the `document:<id>` / `generated-image:<id>`
    pseudo-path, or `<session_id>/<path>` for a workspace file."""

    __tablename__ = "artifact_meta"

    id = Column(Integer, primary_key=True, autoincrement=True)
    owner = Column(String, nullable=False, index=True)
    artifact_key = Column(String, nullable=False)
    pinned_at = Column(DateTime, nullable=True)
    title = Column(String, nullable=True)

    __table_args__ = (Index("ux_artifact_meta_owner_key", "owner", "artifact_key", unique=True),)


class EmailAccount(TimestampMixin, Base):
    """A configured IMAP/SMTP account. Supports multiple accounts per user —
    exactly one row per owner has is_default=True.

    Security note: imap_password / smtp_password are stored Fernet-encrypted
    via src/secret_storage.py. The key lives at data/.app_key (mode 0o600,
    gitignored). Anyone with read access to that file can decrypt every
    row, so the threat model is "stolen SQLite backup" rather than
    "process compromise". On first start any legacy plaintext rows are
    migrated automatically (see _migrate_encrypt_email_passwords).
    """

    __tablename__ = "email_accounts"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False)  # Display name: "Work", "Personal", etc.
    is_default = Column(Boolean, default=False, nullable=False)
    enabled = Column(Boolean, default=True, nullable=False)

    # IMAP (receiving)
    imap_host = Column(String, default="")
    imap_port = Column(Integer, default=993)
    imap_user = Column(String, default="")
    imap_password = Column(String, default="")
    imap_starttls = Column(Boolean, default=True)

    # SMTP (sending)
    smtp_host = Column(String, default="")
    smtp_port = Column(Integer, default=465)
    smtp_security = Column(String, default="ssl")  # ssl | starttls | none
    smtp_user = Column(String, default="")
    smtp_password = Column(String, default="")

    from_address = Column(String, default="")

    __table_args__ = (Index("ix_email_accounts_owner_default", "owner", "is_default"),)


class ModelEndpoint(TimestampMixin, Base):
    """Admin-configured model endpoints. Models are auto-discovered via /v1/models."""

    __tablename__ = "model_endpoints"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)  # Display label, e.g. "Local vLLM", "OpenRouter"
    base_url = Column(String, nullable=False)  # Base URL, e.g. "http://localhost:8002/v1"
    api_key = Column(EncryptedText, nullable=True)  # Optional provider API key, encrypted at rest
    is_enabled = Column(Boolean, default=True)
    hidden_models = Column(Text, nullable=True)  # JSON list of model IDs that failed probing
    cached_models = Column(
        Text, nullable=True
    )  # JSON list of last-known model IDs (avoids probe on list)
    pinned_models = Column(
        Text, nullable=True
    )  # JSON list of admin-pinned model IDs (manual, may not appear in /v1/models)
    model_type = Column(String, nullable=True, default="llm")  # "llm" or "image"
    # auto = classify by URL; local = self-hosted server; api/proxy = external
    # OpenAI-compatible API even when reachable through a private/tailnet IP.
    endpoint_kind = Column(String, nullable=True, default="auto")
    # auto = background refresh with TTL/backoff; manual/disabled = cached-first
    # only unless an explicit endpoint probe is requested.
    model_refresh_mode = Column(String, nullable=True, default="auto")
    model_refresh_interval = Column(Integer, nullable=True, default=None)
    model_refresh_timeout = Column(Integer, nullable=True, default=None)
    # Whether models on this endpoint accept OpenAI-style function
    # schemas + emit `tool_calls`. Auto-detected at Cookbook auto-
    # register time from `--enable-auto-tool-choice` in the serve cmd;
    # can be toggled per-endpoint in the UI. NULL = unknown, falls
    # back to the model-name keyword heuristic in agent_loop.py.
    supports_tools = Column(Boolean, nullable=True, default=None)
    # Admin-pinned capabilities per model, JSON {model_id: {vision, efforts,
    # effort_default, icon}}. Absent keys mean "measure it"
    # (src/model_capabilities.py); a pinned value always wins.
    model_capabilities = Column(Text, nullable=True)
    # Per-user ownership. NULL = legacy/shared (visible to every user) — this
    # is the historical default. When non-null, the model picker only shows
    # the endpoint to that user (admins always see everything).
    owner = Column(String, nullable=True, index=True)


class McpServer(TimestampMixin, Base):
    """Admin-configured MCP (Model Context Protocol) tool servers."""

    __tablename__ = "mcp_servers"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)
    transport = Column(String, nullable=False, default="stdio")  # "stdio" or "sse"
    command = Column(String, nullable=True)  # For stdio: executable path
    args = Column(Text, nullable=True)  # JSON array of command args
    env = Column(Text, nullable=True)  # JSON object of env vars
    url = Column(String, nullable=True)  # For SSE: server URL
    is_enabled = Column(Boolean, default=True)
    oauth_config = Column(Text, nullable=True)  # JSON: provider, keys_file, token_file, scopes
    disabled_tools = Column(Text, nullable=True)  # JSON array of tool names to hide from LLM
    oauth_tokens = Column(
        EncryptedText, nullable=True
    )  # JSON {tokens, client_info} for generic MCP OAuth, encrypted at rest


class Comparison(TimestampMixin, Base):
    """Stores A/B model comparison results."""

    __tablename__ = "comparisons"

    id = Column(String, primary_key=True, index=True)
    session_id = Column(String, nullable=True)  # Parent session context (optional)
    owner = Column(String, nullable=True, index=True)  # username
    prompt = Column(Text, nullable=False)
    model_a = Column(String, nullable=False)
    model_b = Column(String, nullable=False)
    endpoint_a = Column(String, nullable=False)
    endpoint_b = Column(String, nullable=False)
    response_a = Column(Text, nullable=True)
    response_b = Column(Text, nullable=True)
    metrics_a = Column(Text, nullable=True)  # JSON string
    metrics_b = Column(Text, nullable=True)  # JSON string
    winner = Column(String, nullable=True)  # "a", "b", "tie", or null
    is_blind = Column(Boolean, default=True)
    blind_mapping = Column(Text, nullable=True)  # JSON: {"left": "a"/"b", "right": "a"/"b"}
    voted_at = Column(DateTime, nullable=True)

    __table_args__ = (Index("ix_comparisons_voted_at", "voted_at"),)


class Signature(TimestampMixin, Base):
    """User-saved visual signatures (image stamps).

    Reusable across PDF form filling, email composition, and document editing.
    `data_png` is a base64-encoded PNG (no `data:` prefix). The SVG vector
    column is reserved for future smooth vector storage. Both are stored
    Fernet-encrypted at rest (see EncryptedText / src.secret_storage); a
    handwritten signature is sensitive, so it must never sit plaintext in the
    DB file. Existing rows are migrated automatically on startup.
    """

    __tablename__ = "signatures"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False, default="Signature")
    data_png = Column(EncryptedText, nullable=False)  # base64 PNG, encrypted at rest
    width = Column(Integer, nullable=True)
    height = Column(Integer, nullable=True)
    svg = Column(EncryptedText, nullable=True)  # vector signature, encrypted at rest


class ApiToken(TimestampMixin, Base):
    """API tokens for external integrations (n8n, Make, etc.)."""

    __tablename__ = "api_tokens"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False)
    token_hash = Column(String, nullable=False)
    token_prefix = Column(String, nullable=False)  # first 8 chars for display
    scopes = Column(String, nullable=False, default="chat")
    is_active = Column(Boolean, default=True)
    last_used_at = Column(DateTime, nullable=True)


class AssistantEndpoint(TimestampMixin, Base):
    """Named, admin-managed AI endpoints exposed on the LAN.

    Each row bundles an upstream model (via a ModelEndpoint) with a capability
    set — RAG on/off, SQL on/off, reasoning on/off — plus generation params and
    an optional system prompt. The ``slug`` is the OpenAI-compatible ``model``
    id clients pass to POST /v1/chat/completions and that appears in GET
    /v1/models. Invocation is gated by an ``ody_`` API token (chat scope).
    """

    __tablename__ = "assistant_endpoints"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)  # Display label
    slug = Column(String, nullable=False, unique=True, index=True)  # OpenAI "model" id
    description = Column(Text, nullable=True)

    endpoint_id = Column(String, nullable=False)  # ModelEndpoint.id (upstream provider)
    model = Column(String, nullable=True)  # Upstream model id; "" → endpoint's first chat model

    system_prompt = Column(Text, nullable=True)
    temperature = Column(Float, nullable=False, default=0.3)
    max_tokens = Column(Integer, nullable=False, default=4096)

    use_rag = Column(Boolean, default=False)  # Inject knowledge-base RAG context
    use_sql = Column(Boolean, default=False)  # Enable SQL DB tools (force_db)
    reasoning = Column(Boolean, default=True)  # Model thinking/reasoning on/off

    disabled_tools = Column(Text, nullable=True)  # JSON array of tool names to hide
    require_auth = Column(Boolean, default=True)  # If False, /v1 is open on the LAN (no token)
    is_enabled = Column(Boolean, default=True)


class UserTool(TimestampMixin, Base):
    """User-created sandboxed mini-apps/tools."""

    __tablename__ = "user_tools"

    id = Column(String, primary_key=True, index=True)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    icon = Column(String, nullable=True, default="")
    html_content = Column(Text, nullable=False)
    scope = Column(String, nullable=False, default="global")  # "global" or session_id
    session_id = Column(String, ForeignKey("sessions.id", ondelete="SET NULL"), nullable=True)
    owner = Column(String, nullable=True, index=True)  # username
    is_pinned = Column(Boolean, default=False)
    is_active = Column(Boolean, default=True)
    version = Column(Integer, default=1)
    author = Column(String, nullable=True, default="ai")

    session = relationship("Session", backref=backref("user_tools", cascade="all, delete-orphan"))

    __table_args__ = (
        Index("ix_user_tools_scope", "scope"),
        Index("ix_user_tools_active", "is_active"),
    )


class UserToolData(Base):
    """Key-value storage for user tool persistent data."""

    __tablename__ = "user_tool_data"

    id = Column(Integer, primary_key=True, autoincrement=True)
    tool_id = Column(String, ForeignKey("user_tools.id", ondelete="CASCADE"), nullable=False)
    key = Column(String, nullable=False)
    value = Column(Text, nullable=True)
    created_at = Column(DateTime, default=utcnow_naive)
    updated_at = Column(DateTime, default=utcnow_naive, onupdate=utcnow_naive)

    tool = relationship("UserTool", backref=backref("data_entries", cascade="all, delete-orphan"))

    __table_args__ = (Index("ix_user_tool_data_tool_key", "tool_id", "key", unique=True),)


class UiDataSource(Base):
    """A data source an interactive answer (render_ui) may refresh later.

    The model declares it once, at render time; the frame can then only ask the
    host to re-run THIS stored spec with typed, bounded parameters — never a
    query or URL of its own. Bound to the user who received the answer.
    See src/ui_data.py.
    """

    __tablename__ = "ui_data_sources"

    id = Column(Integer, primary_key=True, autoincrement=True)
    ui_id = Column(String, nullable=False)
    source_id = Column(String, nullable=False)
    owner = Column(String, nullable=True, index=True)
    session_id = Column(String, nullable=True, index=True)
    spec = Column(Text, nullable=False)
    created_at = Column(DateTime, default=utcnow_naive)

    __table_args__ = (Index("ix_ui_data_sources_ui_source", "ui_id", "source_id", unique=True),)


class CrewMember(TimestampMixin, Base):
    """A custom AI persona ('crew member') with its own personality, model, tools, and memory scope."""

    __tablename__ = "crew_members"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False)
    avatar = Column(String, nullable=True)
    user_name = Column(String, nullable=True)  # what they call the user
    personality = Column(Text, nullable=True)  # system prompt
    model = Column(String, nullable=True)
    endpoint_url = Column(String, nullable=True)
    greeting = Column(Text, nullable=True)
    enabled_tools = Column(Text, nullable=True)  # JSON array or "all"
    session_id = Column(String, ForeignKey("sessions.id", ondelete="SET NULL"), nullable=True)
    is_active = Column(Boolean, default=True)
    sort_order = Column(Integer, default=0)
    is_default_assistant = Column(
        Boolean, default=False
    )  # singleton per-owner "personal assistant"
    timezone = Column(
        String, nullable=True
    )  # IANA tz name (e.g. "America/New_York") for scheduled check-ins

    session = relationship(
        "Session", foreign_keys=[session_id], backref=backref("crew_member", uselist=False)
    )


class EditorDraft(TimestampMixin, Base):
    """Persisted in-progress gallery-editor session — layered project state
    that the user can close and reopen later. Stores the full layer payload
    as JSON (with base64-encoded PNG dataURLs per layer) plus a small
    thumbnail for the landing-screen list.
    """

    __tablename__ = "editor_drafts"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False, default="Untitled")
    # If the draft was opened FROM a gallery photo, point back at it so we
    # can show "Resuming edit of <photo>" and so reopening that photo picks
    # up the same draft rather than starting fresh.
    source_image_id = Column(String, nullable=True, index=True)
    width = Column(Integer, nullable=True)
    height = Column(Integer, nullable=True)
    # Full draft body — layer pixels (base64 PNG dataURLs), offsets,
    # opacities, visibility, active id, next id, etc. Kept as TEXT/JSON so
    # we don't have to re-shape the model every time the editor adds a
    # new piece of state.
    payload = Column(Text, nullable=False, default="")
    # Tiny preview (data URL, ~128px wide) for the landing list. Stored
    # inline so the list endpoint can return everything in one shot.
    thumbnail = Column(Text, nullable=True)
    is_active = Column(Boolean, default=True)

    __table_args__ = (Index("ix_editor_drafts_owner_updated", "owner", "is_active", "updated_at"),)


def _migrate_add_last_message_at_column():
    """Add last_message_at to sessions + backfill from the latest message
    timestamp per session (fallback to last_accessed / created_at when a
    session has no messages). Idempotent: column-add is guarded, and the
    backfill only touches rows where last_message_at is still NULL so it
    won't clobber live values on later restarts."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "last_message_at" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN last_message_at DATETIME")
        # Backfill any NULL rows: newest message timestamp, else last_accessed,
        # else created_at. Only fills NULLs so it's safe on every startup.
        conn.execute(
            """
            UPDATE sessions
               SET last_message_at = COALESCE(
                   (SELECT MAX(timestamp) FROM chat_messages
                     WHERE chat_messages.session_id = sessions.id),
                   last_accessed,
                   created_at
               )
             WHERE last_message_at IS NULL
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS ix_sessions_last_message_at "
            "ON sessions(archived, last_message_at)"
        )
        conn.commit()
        conn.close()
        logging.getLogger(__name__).info(
            "Migrated: added + backfilled 'last_message_at' on sessions"
        )
    except Exception as e:
        logging.getLogger(__name__).warning(f"last_message_at migration failed: {e}")


def _migrate_add_document_archived_column():
    """Add `archived` to documents (soft-archive flag). Guarded + idempotent."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(documents)")
        columns = [row[1] for row in cursor.fetchall()]
        if "archived" not in columns:
            conn.execute("ALTER TABLE documents ADD COLUMN archived BOOLEAN DEFAULT 0")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'archived' to documents")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"documents.archived migration failed: {e}")


def _migrate_add_owner_column():
    """Add owner column to sessions table if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "owner" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN owner TEXT")
            conn.execute("CREATE INDEX IF NOT EXISTS ix_sessions_owner ON sessions(owner)")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'owner' column to sessions")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration check failed: {e}")


def _migrate_model_endpoints():
    """Recreate model_endpoints table if schema changed (url->base_url)."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "base_url" not in columns:
            conn.execute("DROP TABLE IF EXISTS model_endpoints")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: dropped old model_endpoints table (schema change)"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"model_endpoints migration check failed: {e}")


def _migrate_add_hidden_models_column():
    """Add hidden_models column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "hidden_models" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN hidden_models TEXT")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'hidden_models' column to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"hidden_models migration failed: {e}")


def _migrate_add_model_endpoint_owner_column():
    """Add owner column to model_endpoints if it doesn't exist.

    Without this column, the per-user model picker query
    `(owner == user) | (owner IS NULL)` fails with `OperationalError:
    no such column: model_endpoints.owner`, leaving non-admin users
    with an empty picker even when `allowed_models` is unrestricted.
    Backfills NULL for existing rows (treated as shared by the filter).
    """
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "owner" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN owner VARCHAR")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_model_endpoints_owner ON model_endpoints(owner)"
            )
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'owner' column + index to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"model_endpoints.owner migration failed: {e}")


def _migrate_add_model_type_column():
    """Add model_type column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "model_type" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN model_type TEXT DEFAULT 'llm'")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'model_type' column to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"model_type migration failed: {e}")


def _migrate_add_model_endpoint_refresh_columns():
    """Add endpoint classification / refresh policy columns if missing."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "endpoint_kind" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN endpoint_kind TEXT DEFAULT 'auto'")
        if columns and "model_refresh_mode" not in columns:
            conn.execute(
                "ALTER TABLE model_endpoints ADD COLUMN model_refresh_mode TEXT DEFAULT 'auto'"
            )
        if columns and "model_refresh_interval" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN model_refresh_interval INTEGER")
        if columns and "model_refresh_timeout" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN model_refresh_timeout INTEGER")
        conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"model_endpoints refresh-policy migration failed: {e}")


def _migrate_add_supports_tools_column():
    """Add supports_tools column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "supports_tools" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN supports_tools BOOLEAN")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'supports_tools' column to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"supports_tools migration failed: {e}")


def _migrate_add_model_capabilities_column():
    """Add model_capabilities column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "model_capabilities" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN model_capabilities TEXT")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'model_capabilities' column to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"model_capabilities migration failed: {e}")


def _migrate_add_cached_models_column():
    """Add cached_models column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "cached_models" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN cached_models TEXT")
            conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"cached_models migration failed: {e}")


def _migrate_add_pinned_models_column():
    """Add pinned_models column to model_endpoints if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(model_endpoints)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "pinned_models" not in columns:
            conn.execute("ALTER TABLE model_endpoints ADD COLUMN pinned_models TEXT")
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added 'pinned_models' column to model_endpoints"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"pinned_models migration failed: {e}")


def _migrate_add_notes_sort_order():
    """Add sort_order, image_url, repeat columns to notes if they don't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(notes)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "sort_order" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN sort_order INTEGER DEFAULT 0")
        if columns and "image_url" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN image_url TEXT")
        if columns and "repeat" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN repeat TEXT DEFAULT 'none'")
        if columns and "ai_classification" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN ai_classification TEXT")
        if columns and "ai_content_hash" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN ai_content_hash TEXT")
        if columns and "agent_session_id" not in columns:
            conn.execute("ALTER TABLE notes ADD COLUMN agent_session_id TEXT")
        conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"notes migration failed: {e}")


def _migrate_add_mode_column():
    """Add mode column to sessions table if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "mode" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN mode TEXT")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'mode' column to sessions")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration check for mode failed: {e}")


def _migrate_add_folder_column():
    """Add folder column to sessions table if it doesn't exist."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "folder" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN folder TEXT")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'folder' column to sessions")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration check for folder failed: {e}")


def _migrate_add_section_unread_columns():
    """Add the sidebar section label, unread flag and fork source to sessions."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "section" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN section TEXT")
        if "unread" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN unread BOOLEAN DEFAULT 0")
        if "forked_from" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN forked_from TEXT")
        conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration check for section/unread failed: {e}")


def _migrate_folders_to_projects():
    """Add the project columns to sessions and turn each folder label into a project.

    A project used to be nothing but a label on its chats, per owner. Runs when the
    column appears, so later labels stay plain labels. The chats' workspaces are
    copied into the projects' shared ones by the boot task: the sandbox is not
    reachable from here, so `workspace_merged` stays false until it has done so.
    """
    import sqlite3
    import uuid

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        columns = [row[1] for row in conn.execute("PRAGMA table_info(sessions)").fetchall()]
        if "workspace_merged" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN workspace_merged BOOLEAN DEFAULT 1")
        if "project_id" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN project_id TEXT")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_sessions_project_id ON sessions(project_id)"
            )
            labels = conn.execute(
                "SELECT DISTINCT owner, folder FROM sessions "
                "WHERE folder IS NOT NULL AND folder != ''"
            ).fetchall()
            now = utcnow_naive().isoformat(" ")
            for owner, folder in labels:
                project_id = str(uuid.uuid4())
                conn.execute(
                    "INSERT INTO projects (id, name, description, owner, created_at, updated_at) "
                    "VALUES (?, ?, '', ?, ?, ?)",
                    (project_id, folder, owner, now, now),
                )
                conn.execute(
                    "UPDATE sessions SET project_id = ?, workspace_merged = 0, folder = NULL "
                    "WHERE folder = ? AND owner IS ?",
                    (project_id, folder, owner),
                )
        conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration of folders to projects failed: {e}")


def _migrate_add_token_columns():
    """Add cumulative token tracking columns to sessions table."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(sessions)")
        columns = [row[1] for row in cursor.fetchall()]
        if "total_input_tokens" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN total_input_tokens INTEGER DEFAULT 0")
            conn.execute("ALTER TABLE sessions ADD COLUMN total_output_tokens INTEGER DEFAULT 0")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added token tracking columns to sessions")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration check for token columns failed: {e}")


def _migrate_add_owner_to_table(table_name: str, index_name: str):
    """Generic helper: add owner TEXT column + index to a table if missing."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute(f"PRAGMA table_info({table_name})")
        columns = [row[1] for row in cursor.fetchall()]
        if "owner" not in columns:
            conn.execute(f"ALTER TABLE {table_name} ADD COLUMN owner TEXT")
            conn.execute(f"CREATE INDEX IF NOT EXISTS {index_name} ON {table_name}(owner)")
            conn.commit()
            logging.getLogger(__name__).info(f"Migrated: added 'owner' column to {table_name}")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"Migration owner column for {table_name} failed: {e}")


def _migrate_add_multiuser_owner_columns():
    """Add owner column to gallery_images, user_tools, comparisons."""
    _migrate_add_owner_to_table("gallery_images", "ix_gallery_images_owner")
    _migrate_add_owner_to_table("user_tools", "ix_user_tools_owner")
    _migrate_add_owner_to_table("comparisons", "ix_comparisons_owner")
    _migrate_add_owner_to_table("api_tokens", "ix_api_tokens_owner")
    # documents derived ownership from their session join until this column
    # existed; the legacy-owner sweep (below) backfills it on the next boot.
    _migrate_add_owner_to_table("documents", "ix_documents_owner")


def _migrate_add_api_token_scopes_column():
    """Add API token scopes for existing installs.

    Existing tokens get the current only-supported scope (`chat`) so they keep
    working after the schema migration, but route checks no longer treat tokens
    as an unscoped bearer credential.
    """
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        columns = [row[1] for row in conn.execute("PRAGMA table_info(api_tokens)").fetchall()]
        if columns and "scopes" not in columns:
            conn.execute("ALTER TABLE api_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT 'chat'")
            conn.execute(
                "UPDATE api_tokens SET scopes = 'chat' WHERE scopes IS NULL OR scopes = ''"
            )
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added scopes column to api_tokens")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"api_tokens.scopes migration failed: {e}")


def _prefs_enabled_skill_names() -> set:
    """Every skill name any user had enabled under the old per-user prefs key.

    Read straight off the prefs JSON (both the multi-user `_users` shape and
    the legacy flat one) so the migration doesn't depend on the routes layer.
    """
    import json

    names: set = set()
    # prefs_routes opens this path relative to the CWD; prefer that, then fall
    # back to the repo's data dir so the backfill still works off-tree.
    from src.constants import DATA_DIR

    candidates = (
        os.path.join("data", "user_prefs.json"),
        os.path.join(DATA_DIR, "user_prefs.json"),
    )
    data = None
    for path in candidates:
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            break
        except (OSError, json.JSONDecodeError):
            continue
    if data is None:
        return names
    if not isinstance(data, dict):
        return names
    buckets = data["_users"].values() if isinstance(data.get("_users"), dict) else [data]
    for prefs in buckets:
        raw = prefs.get("shared_skills_enabled") if isinstance(prefs, dict) else None
        if isinstance(raw, list):
            names.update(str(n) for n in raw)
    return names


def _migrate_add_shared_skill_enabled():
    """Move shared-skill activation from per-user prefs to a global admin flag.

    Skills used to be opt-in per user (prefs key `shared_skills_enabled`); they
    are now switched on deployment-wide by an admin. The new column defaults to
    OFF, so backfill it with the union of what users had enabled — otherwise an
    upgrade would silently take everyone's working skills away.
    """
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    log = logging.getLogger(__name__)
    try:
        conn = sqlite3.connect(db_path)
        columns = [row[1] for row in conn.execute("PRAGMA table_info(shared_skills)").fetchall()]
        if columns and "enabled" not in columns:
            conn.execute("ALTER TABLE shared_skills ADD COLUMN enabled BOOLEAN NOT NULL DEFAULT 0")
            names = _prefs_enabled_skill_names()
            if names:
                conn.executemany(
                    "UPDATE shared_skills SET enabled = 1 WHERE name = ?",
                    [(n,) for n in sorted(names)],
                )
            conn.commit()
            log.info("Migrated: added shared_skills.enabled (%d skill(s) carried over)", len(names))
        conn.close()
    except Exception as e:
        log.warning(f"shared_skills.enabled migration failed: {e}")


def _migrate_assign_legacy_owner():
    """Assign all null-owner data to the first (admin) user.

    Runs at boot AND periodically (sweep_null_owners) so that data created
    while auth is disabled / middleware is bypassed via localhost doesn't
    sit in the DB as world-visible. Previously only swept 5 tables; the
    actual set of owner-bearing tables is much larger.
    """
    import json as _json
    import sqlite3

    # Find admin user from auth.json. The auth schema uses `is_admin: True`,
    # not `role: "admin"` — old code looked for the wrong field and silently
    # fell through to "first user" every time.
    auth_path = os.path.join(os.path.dirname(DATABASE_URL.replace("sqlite:///", "")), "auth.json")
    if not os.path.isabs(auth_path):
        auth_path = os.path.join("data", "auth.json")
    admin_user = None
    try:
        with open(auth_path, "r", encoding="utf-8") as f:
            auth_data = _json.load(f)
        users = auth_data.get("users", {})
        if users:
            for uname, udata in users.items():
                if udata.get("is_admin") is True:
                    admin_user = uname
                    break
            if not admin_user:
                admin_user = next(iter(users))
    except Exception:
        pass

    if not admin_user:
        return

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return

    logger = logging.getLogger(__name__)
    try:
        conn = sqlite3.connect(db_path)
        # Every table with an `owner` column. New tables added later will be
        # picked up automatically because we only UPDATE when the column
        # exists; the explicit list documents intent.
        tables = [
            "sessions",
            "gallery_images",
            "user_tools",
            "comparisons",
            "documents",
            "signatures",
            "notes",
            "calendars",
            "calendar_events",
            "integrations",
            "crew_members",
            "gallery_albums",
            "gallery_people",
            "user_tool_data",
            "api_tokens",
        ]
        for table in tables:
            try:
                cursor = conn.execute(f"PRAGMA table_info({table})")
                columns = [row[1] for row in cursor.fetchall()]
                if "owner" in columns:
                    res = conn.execute(
                        f"UPDATE {table} SET owner = ? WHERE owner IS NULL", (admin_user,)
                    )
                    if res.rowcount > 0:
                        logger.info(
                            f"Assigned {res.rowcount} legacy rows in {table} to '{admin_user}'"
                        )
            except Exception as e:
                logger.warning(f"Legacy owner assignment for {table} failed: {e}")
        conn.commit()
        conn.close()
    except Exception as e:
        logger.warning(f"Legacy owner migration failed: {e}")

    # Also migrate user_prefs.json to per-user format
    prefs_path = os.path.join("data", "user_prefs.json")
    try:
        if os.path.exists(prefs_path):
            with open(prefs_path, "r", encoding="utf-8") as f:
                prefs = _json.load(f)
            if "_users" not in prefs and prefs:
                # Flat format → nest under admin user
                new_prefs = {"_users": {admin_user: prefs}}
                with open(prefs_path, "w", encoding="utf-8") as f:
                    _json.dump(new_prefs, f, indent=2)
                logger.info(f"Migrated user_prefs.json to per-user format under '{admin_user}'")
    except Exception as e:
        logger.warning(f"user_prefs.json migration failed: {e}")


def _migrate_backfill_document_owner_from_session():
    """Backfill documents.owner from the owner of the linked chat session.

    Must run AFTER the owner column is added and BEFORE the blanket
    legacy-owner sweep, so session-linked docs get their *true* owner
    while only genuinely orphaned (sessionless) docs fall through to the
    admin assignment. Idempotent — only touches NULL-owner rows."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(documents)"))]
            if "owner" not in cols:
                return
            res = conn.execute(
                text(
                    "UPDATE documents SET owner = ("
                    "  SELECT s.owner FROM sessions s WHERE s.id = documents.session_id"
                    ") WHERE owner IS NULL AND session_id IS NOT NULL "
                    "AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = documents.session_id "
                    "            AND s.owner IS NOT NULL)"
                )
            )
            conn.commit()
            if res.rowcount:
                logging.getLogger(__name__).info(
                    f"Backfilled owner on {res.rowcount} session-linked documents"
                )
    except Exception as e:
        logging.getLogger(__name__).warning(f"document owner backfill: {e}")


def _migrate_add_tidy_verdict():
    """Add tidy_verdict column to documents table if missing."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(documents)"))]
            if "tidy_verdict" not in cols:
                conn.execute(text("ALTER TABLE documents ADD COLUMN tidy_verdict VARCHAR"))
                conn.commit()
                logging.getLogger(__name__).info("Added tidy_verdict column to documents")
    except Exception as e:
        logging.getLogger(__name__).warning(f"tidy_verdict migration: {e}")


def _migrate_add_doc_source_email_cols():
    """Add source-email provenance columns to documents (for the Sign-and-Reply flow)."""
    cols_to_add = {
        "source_email_uid": "VARCHAR",
        "source_email_folder": "VARCHAR",
        "source_email_account_id": "VARCHAR",
        "source_email_message_id": "VARCHAR",
    }
    try:
        with engine.connect() as conn:
            existing = {r[1] for r in conn.execute(text("PRAGMA table_info(documents)"))}
            for col, spec in cols_to_add.items():
                if col not in existing:
                    conn.execute(text(f"ALTER TABLE documents ADD COLUMN {col} {spec}"))
                    logging.getLogger(__name__).info(f"Added {col} column to documents")
            # Index for lookup-by-message-id (the "find existing draft" path)
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_documents_source_email_message_id "
                    "ON documents (source_email_message_id)"
                )
            )
            conn.commit()
    except Exception as e:
        logging.getLogger(__name__).warning(f"doc source-email migration: {e}")


def _migrate_add_oauth_config():
    """Add oauth_config column to mcp_servers table if missing."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(mcp_servers)"))]
            if "oauth_config" not in cols:
                conn.execute(text("ALTER TABLE mcp_servers ADD COLUMN oauth_config TEXT"))
                conn.commit()
                logging.getLogger(__name__).info("Added oauth_config column to mcp_servers")
    except Exception as e:
        logging.getLogger(__name__).warning(f"oauth_config migration: {e}")


def _migrate_add_crew_member_id():
    """Add crew_member_id column to sessions table if missing."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(sessions)"))]
            if "crew_member_id" not in cols:
                conn.execute(text("ALTER TABLE sessions ADD COLUMN crew_member_id TEXT"))
                conn.commit()
                logging.getLogger(__name__).info("Added crew_member_id column to sessions")
    except Exception as e:
        logging.getLogger(__name__).warning(f"crew_member_id migration: {e}")


def _migrate_add_disabled_tools():
    """Add disabled_tools column to mcp_servers table if missing."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(mcp_servers)"))]
            if "disabled_tools" not in cols:
                conn.execute(text("ALTER TABLE mcp_servers ADD COLUMN disabled_tools TEXT"))
                conn.commit()
                logging.getLogger(__name__).info("Added disabled_tools column to mcp_servers")
    except Exception as e:
        logging.getLogger(__name__).warning(f"disabled_tools migration: {e}")


def _migrate_add_mcp_oauth_tokens_column():
    """Add oauth_tokens column to mcp_servers table if missing.

    The model declares this column as EncryptedText, but the SQL type is plain
    TEXT on purpose: EncryptedText is a SQLAlchemy TypeDecorator that encrypts at
    the Python layer and stores the ciphertext as TEXT, so the DB column type is
    TEXT. This matches the existing encrypted columns (see _migrate_encrypt_*)."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(mcp_servers)"))]
            if "oauth_tokens" not in cols:
                conn.execute(text("ALTER TABLE mcp_servers ADD COLUMN oauth_tokens TEXT"))
                conn.commit()
                logging.getLogger(__name__).info("Added oauth_tokens column to mcp_servers")
    except Exception as e:
        logging.getLogger(__name__).warning(f"oauth_tokens migration: {e}")


def _migrate_add_assistant_columns():
    """Add is_default_assistant + timezone columns to crew_members for the personal-assistant feature."""
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(crew_members)"))]
            if "is_default_assistant" not in cols:
                conn.execute(
                    text(
                        "ALTER TABLE crew_members ADD COLUMN is_default_assistant BOOLEAN DEFAULT 0"
                    )
                )
                conn.commit()
                logging.getLogger(__name__).info(
                    "Added is_default_assistant column to crew_members"
                )
            if "timezone" not in cols:
                conn.execute(text("ALTER TABLE crew_members ADD COLUMN timezone TEXT"))
                conn.commit()
                logging.getLogger(__name__).info("Added timezone column to crew_members")
    except Exception as e:
        logging.getLogger(__name__).warning(f"assistant columns migration: {e}")


def _migrate_add_assistant_endpoint_require_auth():
    """Add require_auth to assistant_endpoints (LAN OpenAI endpoints).

    Existing rows default to True (token required) — the safe default, matching
    the pre-toggle behaviour where every /v1 call needed an `ody_` token.
    """
    try:
        with engine.connect() as conn:
            cols = [r[1] for r in conn.execute(text("PRAGMA table_info(assistant_endpoints)"))]
            if cols and "require_auth" not in cols:
                conn.execute(
                    text(
                        "ALTER TABLE assistant_endpoints ADD COLUMN require_auth BOOLEAN DEFAULT 1"
                    )
                )
                conn.commit()
                logging.getLogger(__name__).info("Added require_auth column to assistant_endpoints")
    except Exception as e:
        logging.getLogger(__name__).warning(f"assistant_endpoints require_auth migration: {e}")


class Note(TimestampMixin, Base):
    """A Google Keep-style note or checklist."""

    __tablename__ = "notes"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    title = Column(String, default="")
    content = Column(Text, nullable=True)
    items = Column(Text, nullable=True)  # JSON string of [{text, done}]
    note_type = Column(String, default="note")  # "note" or "checklist"
    color = Column(String, nullable=True)
    label = Column(String, nullable=True)
    pinned = Column(Boolean, default=False)
    archived = Column(Boolean, default=False)
    due_date = Column(String, nullable=True)
    source = Column(String, default="user")  # "user" or "agent"
    session_id = Column(String, nullable=True)
    sort_order = Column(Integer, default=0)
    image_url = Column(String, nullable=True)  # uploaded image URL (relative path)
    repeat = Column(String, default="none")  # none, daily, weekly, monthly, yearly
    # Auto-AI fields — populated by /api/notes/{id}/classify. The classification
    # JSON shape is { kind, solvable, confidence, task_prompt, tools, items?: [...] }.
    # Content hash gates re-classification (avoid LLM spend on every save).
    ai_classification = Column(Text, nullable=True)
    ai_content_hash = Column(String, nullable=True)
    # Chat session spawned by the note's "Agent" button (solve-this-todo).
    # The note shows a clickable tag that opens this session for review.
    agent_session_id = Column(String, nullable=True)


class CalendarCal(TimestampMixin, Base):
    """A calendar (e.g. 'Personal', 'TimeTree')."""

    __tablename__ = "calendars"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False)
    color = Column(String, default="#5b8abf")
    source = Column(String, default="local")  # "local" or "timetree"

    events = relationship("CalendarEvent", back_populates="calendar", cascade="all, delete-orphan")


class CalendarEvent(TimestampMixin, Base):
    """A calendar event."""

    __tablename__ = "calendar_events"

    uid = Column(String, primary_key=True, index=True)
    calendar_id = Column(String, ForeignKey("calendars.id"), nullable=False, index=True)
    summary = Column(String, nullable=False, default="")
    description = Column(Text, default="")
    location = Column(String, default="")
    dtstart = Column(DateTime, nullable=False, index=True)
    dtend = Column(DateTime, nullable=False)
    all_day = Column(Boolean, default=False)
    # True when dtstart/dtend are stored as UTC instants (set on import paths
    # that preserve the source TZID). False = legacy naive-local. Drives the
    # `Z`-suffix on serialization so the frontend interprets correctly.
    is_utc = Column(Boolean, default=False, nullable=False)
    rrule = Column(String, default="")
    color = Column(String, nullable=True)  # per-event color override
    status = Column(String, default="confirmed")  # confirmed, cancelled
    importance = Column(String, default="normal")  # low | normal | high | critical
    event_type = Column(
        String, nullable=True
    )  # work | personal | health | travel | meal | social | admin | other
    last_pinged = Column(DateTime, nullable=True)  # last time the assistant pinged about this event
    # "caldav" = pulled from a CalDAV server (so the sync may prune it when it
    # vanishes upstream). NULL/local = created locally (agent, email triage, or
    # a UI event whose write-back failed) and must NOT be pruned by the sync.
    origin = Column(String, nullable=True, index=True)

    calendar = relationship("CalendarCal", back_populates="events")


class Integration(TimestampMixin, Base):
    """An external service connection (email, RSS, webhook, etc.)."""

    __tablename__ = "integrations"

    id = Column(String, primary_key=True, index=True)
    owner = Column(String, nullable=True, index=True)
    name = Column(String, nullable=False)
    type = Column(String, nullable=False)  # "email", "rss", "webhook"
    config = Column(JSON, nullable=True)  # type-specific config
    enabled = Column(Boolean, default=True)


class SharedSkill(TimestampMixin, Base):
    """A user-uploaded SKILL.md shared with every user (Claude-style skills).

    The full markdown (YAML frontmatter with `name` + `description`, free-form
    body) is stored verbatim in `content`. Whether a skill is active is a
    deployment-wide decision made by admins (`enabled`), not a per-user
    preference: an enabled skill is offered to every user's agent.
    """

    __tablename__ = "shared_skills"

    name = Column(String, primary_key=True, index=True)  # kebab-case slug
    description = Column(String, nullable=False, default="")
    content = Column(Text, nullable=False)
    uploaded_by = Column(String, nullable=True, index=True)
    # Admin-controlled, global. Skills stay OFF until an admin turns them on.
    enabled = Column(Boolean, nullable=False, default=False)

    files = relationship("SharedSkillFile", cascade="all, delete-orphan", passive_deletes=True)


class SharedSkillFile(TimestampMixin, Base):
    """A bundled resource inside a shared skill (references/*, scripts/*, …).

    Multi-file Claude-style skill bundles: SKILL.md lives on SharedSkill;
    every other file of the uploaded zip is a row here, keyed by its
    POSIX-relative path inside the bundle.
    """

    __tablename__ = "shared_skill_files"

    id = Column(Integer, primary_key=True, autoincrement=True)
    skill_name = Column(
        String,
        ForeignKey("shared_skills.name", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    path = Column(String, nullable=False)
    content = Column(LargeBinary, nullable=False)

    __table_args__ = (Index("ix_shared_skill_files_unique", "skill_name", "path", unique=True),)


class Ticket(TimestampMixin, Base):
    """A support ticket a user files for the admins.

    Chats are attached as *snapshots* (see :class:`TicketAttachment`), not as
    live references: the admin reading the ticket must see what the reporter
    saw, even if the chat is edited or deleted afterwards, and the snapshot is
    the only thing an admin is allowed to read out of someone else's chat.
    """

    __tablename__ = "tickets"

    id = Column(String, primary_key=True, index=True)
    title = Column(String, nullable=False)
    body = Column(Text, nullable=False, default="")
    # 'open' while it needs attention, 'archived' once an admin marks it done.
    status = Column(String, nullable=False, default="open", index=True)
    created_by = Column(String, nullable=True, index=True)  # username; null = auth disabled
    resolved_at = Column(DateTime, nullable=True)
    resolved_by = Column(String, nullable=True)

    attachments = relationship(
        "TicketAttachment", cascade="all, delete-orphan", passive_deletes=True
    )


class TicketAttachment(TimestampMixin, Base):
    """A frozen copy of one chat transcript attached to a ticket."""

    __tablename__ = "ticket_attachments"

    id = Column(String, primary_key=True, index=True)
    ticket_id = Column(
        String, ForeignKey("tickets.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # Kept for reference only — the chat may be gone by the time it's read.
    session_id = Column(String, nullable=True)
    session_name = Column(String, nullable=False, default="")
    message_count = Column(Integer, nullable=False, default=0)
    # JSON array — the snapshot itself. Format 1 rows hold flat
    # {role, content, timestamp?} entries; format 2 holds the full
    # {role, content, metadata} shape the chat UI renders from, so an admin sees
    # reasoning, tool calls and citations exactly as the reporter did.
    transcript = Column(Text, nullable=False, default="[]")
    format_version = Column(Integer, nullable=False, default=1)
    # Session owner at snapshot time — needed to fetch the chat's workspace
    # artifacts, which live under the reporter's sandbox user.
    owner = Column(String, nullable=True)
    # JSON array: the artifact manifest frozen at submit time (name/path/size).
    artifacts = Column(Text, nullable=False, default="[]")
    # JSON object mapping opaque ref → resource descriptor. Every image or file
    # the transcript points at is rewritten to a ticket-scoped URL carrying one
    # of these refs, so serving it never needs to widen any other route's access
    # rules: an admin can read exactly what this ticket froze, nothing else.
    media = Column(Text, nullable=False, default="{}")


def _migrate_seed_email_account():
    """If email_accounts is empty and settings.json has legacy flat imap_host/smtp_host
    keys, create a single default account from them so nothing breaks for users who
    upgraded. Safe to run repeatedly — it short-circuits once any row exists."""
    try:
        with engine.connect() as conn:
            tables = [
                r[0]
                for r in conn.execute(
                    text(
                        "SELECT name FROM sqlite_master WHERE type='table' AND name='email_accounts'"
                    )
                )
            ]
            if "email_accounts" not in tables:
                return
            existing = conn.execute(text("SELECT COUNT(*) FROM email_accounts")).scalar() or 0
            if existing > 0:
                return

        import json as _json
        import uuid as _uuid
        from pathlib import Path

        settings_file = Path("data/settings.json")
        if not settings_file.exists():
            return
        try:
            s = _json.loads(settings_file.read_text(encoding="utf-8"))
        except Exception:
            return

        imap_host = (s.get("imap_host") or "").strip()
        smtp_host = (s.get("smtp_host") or "").strip()
        if not imap_host and not smtp_host:
            return  # nothing to migrate

        now = utcnow_naive()
        with engine.begin() as conn:
            conn.execute(
                text("""
                INSERT INTO email_accounts
                  (id, owner, name, is_default, enabled,
                   imap_host, imap_port, imap_user, imap_password, imap_starttls,
                   smtp_host, smtp_port, smtp_user, smtp_password,
                   from_address, created_at, updated_at)
                VALUES
                  (:id, :owner, :name, :is_default, :enabled,
                   :imap_host, :imap_port, :imap_user, :imap_password, :imap_starttls,
                   :smtp_host, :smtp_port, :smtp_user, :smtp_password,
                   :from_address, :created_at, :updated_at)
            """),
                {
                    "id": _uuid.uuid4().hex,
                    "owner": None,
                    "name": "Default",
                    "is_default": True,
                    "enabled": True,
                    "imap_host": imap_host,
                    "imap_port": int(s.get("imap_port") or 993),
                    "imap_user": s.get("imap_user") or "",
                    "imap_password": s.get("imap_password") or "",
                    "imap_starttls": bool(s.get("imap_starttls", True)),
                    "smtp_host": smtp_host,
                    "smtp_port": int(s.get("smtp_port") or 465),
                    "smtp_user": s.get("smtp_user") or "",
                    "smtp_password": s.get("smtp_password") or "",
                    "from_address": s.get("email_from") or "",
                    "created_at": now,
                    "updated_at": now,
                },
            )
            logging.getLogger(__name__).info("Seeded email_accounts 'Default' from settings.json")
    except Exception as e:
        logging.getLogger(__name__).warning(f"seed email account migration: {e}")


# WARNING: Foreign-key enforcement is enabled globally for all SQLite connections.
# Any future migrations or schema changes that temporarily violate foreign-key
# constraints will fail. To perform such operations, foreign_keys must be
# temporarily disabled around the migration workflow.
def init_db():
    """
    Initialize the database by creating all tables.
    Should be called when starting the application.
    """
    _migrate_model_endpoints()
    Base.metadata.create_all(bind=engine)
    _migrate_add_hidden_models_column()
    _migrate_add_cached_models_column()
    _migrate_add_pinned_models_column()
    _migrate_add_notes_sort_order()
    _migrate_add_model_type_column()
    _migrate_add_model_endpoint_refresh_columns()
    _migrate_add_model_endpoint_owner_column()
    _migrate_add_supports_tools_column()
    _migrate_add_model_capabilities_column()
    _migrate_add_owner_column()
    _migrate_add_document_archived_column()
    _migrate_add_last_message_at_column()
    _migrate_add_folder_column()
    _migrate_add_section_unread_columns()
    _migrate_folders_to_projects()
    _migrate_add_token_columns()
    _migrate_add_mode_column()
    _migrate_add_multiuser_owner_columns()
    _migrate_add_api_token_scopes_column()
    _migrate_add_shared_skill_enabled()
    _migrate_backfill_document_owner_from_session()
    _migrate_assign_legacy_owner()
    _migrate_add_tidy_verdict()
    _migrate_add_doc_source_email_cols()
    _migrate_add_oauth_config()
    _migrate_add_disabled_tools()
    _migrate_add_mcp_oauth_tokens_column()
    _migrate_add_crew_member_id()
    _migrate_add_assistant_columns()
    _migrate_add_assistant_endpoint_require_auth()
    _migrate_add_email_smtp_security()
    _migrate_seed_email_account()
    _migrate_add_calendar_metadata()
    _migrate_add_calendar_is_utc()
    _migrate_add_calendar_origin()
    _migrate_encrypt_email_passwords()
    _migrate_encrypt_signatures()
    _migrate_encrypt_endpoint_keys()
    _migrate_add_ticket_attachment_detail_columns()


def _migrate_add_ticket_attachment_detail_columns():
    """Add the columns a full-fidelity ticket snapshot needs.

    Rows written before this keep format_version 1 (flat role/content/timestamp
    transcripts) and are still rendered — the reader branches on the version
    rather than assuming every snapshot carries reasoning and tool calls."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    additions = {
        "format_version": "ALTER TABLE ticket_attachments ADD COLUMN format_version INTEGER DEFAULT 1 NOT NULL",
        "owner": "ALTER TABLE ticket_attachments ADD COLUMN owner TEXT",
        "artifacts": "ALTER TABLE ticket_attachments ADD COLUMN artifacts TEXT DEFAULT '[]' NOT NULL",
        "media": "ALTER TABLE ticket_attachments ADD COLUMN media TEXT DEFAULT '{}' NOT NULL",
    }
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(ticket_attachments)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns:
            added = [name for name in additions if name not in columns]
            for name in added:
                conn.execute(additions[name])
            if added:
                conn.commit()
                logging.getLogger(__name__).info(
                    "Migrated: added %s to ticket_attachments", ", ".join(added)
                )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"ticket_attachments detail migration failed: {e}")


def _migrate_add_email_smtp_security():
    """Add explicit SMTP security mode for Proton Bridge/custom local SMTP."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(email_accounts)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "smtp_security" not in columns:
            conn.execute("ALTER TABLE email_accounts ADD COLUMN smtp_security TEXT DEFAULT 'ssl'")
            conn.execute(
                "UPDATE email_accounts SET smtp_security = CASE "
                "WHEN COALESCE(smtp_port, 465) = 587 THEN 'starttls' "
                "WHEN COALESCE(smtp_port, 465) = 465 THEN 'ssl' "
                "ELSE 'ssl' END "
                "WHERE smtp_security IS NULL OR smtp_security = ''"
            )
            conn.commit()
            logging.getLogger(__name__).info(
                "Migrated: added smtp_security column to email_accounts"
            )
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"smtp_security migration skipped: {e}")


def _migrate_encrypt_endpoint_keys():
    """Encrypt any plaintext provider API keys in model_endpoints. Idempotent;
    raw SQL so the EncryptedText decorator isn't applied twice."""
    try:
        from src.secret_storage import encrypt, is_encrypted
    except Exception as e:
        logger.warning(f"secret_storage import failed; skipping endpoint-key migration: {e}")
        return
    try:
        with engine.connect() as conn:
            rows = conn.execute(text("SELECT id, api_key FROM model_endpoints")).fetchall()
            migrated = 0
            for rid, key in rows:
                if key and not is_encrypted(key):
                    conn.execute(
                        text("UPDATE model_endpoints SET api_key = :k WHERE id = :id"),
                        {"k": encrypt(key), "id": rid},
                    )
                    migrated += 1
            if migrated:
                conn.commit()
                logger.info(f"Encrypted plaintext API key on {migrated} endpoint row(s)")
    except Exception as e:
        logger.warning(f"Endpoint-key encryption migration skipped: {e}")


def _migrate_encrypt_signatures():
    """Encrypt any plaintext signature images still in the signatures table.
    Idempotent — rows already prefixed with `enc:` are skipped. Uses raw SQL
    so the EncryptedText type decorator isn't applied twice."""
    try:
        from src.secret_storage import encrypt, is_encrypted
    except Exception as e:
        logger.warning(f"secret_storage import failed; skipping signature migration: {e}")
        return
    try:
        with engine.connect() as conn:
            rows = conn.execute(text("SELECT id, data_png, svg FROM signatures")).fetchall()
            migrated = 0
            for rid, data_png, svg in rows:
                updates = {}
                if data_png and not is_encrypted(data_png):
                    updates["data_png"] = encrypt(data_png)
                if svg and not is_encrypted(svg):
                    updates["svg"] = encrypt(svg)
                if updates:
                    sets = ", ".join(f"{k} = :{k}" for k in updates)
                    conn.execute(
                        text(f"UPDATE signatures SET {sets} WHERE id = :id"), {**updates, "id": rid}
                    )
                    migrated += 1
            if migrated:
                conn.commit()
                logger.info(f"Encrypted plaintext signature(s) on {migrated} row(s)")
    except Exception as e:
        logger.warning(f"Signature encryption migration skipped: {e}")


def _migrate_encrypt_email_passwords():
    """Encrypt any plaintext IMAP/SMTP passwords still in the email_accounts
    table. Idempotent — rows already prefixed with `enc:` are skipped.
    Safe to run on every startup."""
    try:
        from src.secret_storage import encrypt, is_encrypted
    except Exception as e:
        logger.warning(f"secret_storage import failed; skipping password migration: {e}")
        return
    try:
        with engine.connect() as conn:
            rows = conn.execute(
                text("SELECT id, imap_password, smtp_password FROM email_accounts")
            ).fetchall()
            migrated = 0
            for row in rows:
                rid, imap_pw, smtp_pw = row
                updates = {}
                if imap_pw and not is_encrypted(imap_pw):
                    updates["imap_password"] = encrypt(imap_pw)
                if smtp_pw and not is_encrypted(smtp_pw):
                    updates["smtp_password"] = encrypt(smtp_pw)
                if updates:
                    sets = ", ".join(f"{k} = :{k}" for k in updates)
                    params = {**updates, "id": rid}
                    conn.execute(text(f"UPDATE email_accounts SET {sets} WHERE id = :id"), params)
                    migrated += 1
            if migrated:
                conn.commit()
                logger.info(f"Encrypted plaintext passwords on {migrated} email account row(s)")
    except Exception as e:
        logger.warning(f"Password migration failed (will retry next start): {e}")


def _migrate_add_calendar_is_utc():
    """Add is_utc column to calendar_events so imported events can preserve
    their original UTC timestamps (Z-suffix on the wire) without touching
    legacy naive-local rows."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(calendar_events)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "is_utc" not in columns:
            conn.execute("ALTER TABLE calendar_events ADD COLUMN is_utc BOOLEAN DEFAULT 0 NOT NULL")
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'is_utc' column to calendar_events")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"is_utc migration failed: {e}")


def _migrate_add_calendar_origin():
    """Add `origin` to calendar_events so the CalDAV sync can tell server-pulled
    rows (prunable when they vanish upstream) from locally-created ones (agent /
    email triage / failed write-back), which must never be pruned. Idempotent."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(calendar_events)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "origin" not in columns:
            conn.execute("ALTER TABLE calendar_events ADD COLUMN origin TEXT")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_calendar_events_origin ON calendar_events(origin)"
            )
            conn.commit()
            logging.getLogger(__name__).info("Migrated: added 'origin' column to calendar_events")
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"calendar_events.origin migration failed: {e}")


def _migrate_add_calendar_metadata():
    """Add importance/event_type/last_pinged columns to calendar_events table."""
    import sqlite3

    db_path = DATABASE_URL.replace("sqlite:///", "")
    if not os.path.exists(db_path):
        return
    try:
        conn = sqlite3.connect(db_path)
        cursor = conn.execute("PRAGMA table_info(calendar_events)")
        columns = [row[1] for row in cursor.fetchall()]
        if columns and "importance" not in columns:
            conn.execute("ALTER TABLE calendar_events ADD COLUMN importance TEXT DEFAULT 'normal'")
        if columns and "event_type" not in columns:
            conn.execute("ALTER TABLE calendar_events ADD COLUMN event_type TEXT")
        if columns and "last_pinged" not in columns:
            conn.execute("ALTER TABLE calendar_events ADD COLUMN last_pinged DATETIME")
        conn.commit()
        conn.close()
    except Exception as e:
        logging.getLogger(__name__).warning(f"calendar_events migration failed: {e}")


def get_db():
    """
    Dependency to get a database session.
    Used in FastAPI routes to inject database sessions.
    """
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


from contextlib import contextmanager
from typing import Generator


@contextmanager
def get_db_session() -> Generator:
    """Context manager for database sessions"""
    session = SessionLocal()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def bulk_insert_messages(session_id: str, messages: list):
    """Efficiently insert multiple messages"""
    with get_db_session() as db:
        db.bulk_insert_mappings(
            ChatMessage,
            [
                {
                    "session_id": session_id,
                    "role": msg["role"],
                    "content": msg["content"],
                    "timestamp": utcnow_naive(),
                }
                for msg in messages
            ],
        )


def cleanup_old_sessions(days: int = 30):
    """Remove sessions older than specified days"""
    from datetime import timedelta

    with get_db_session() as db:
        cutoff_date = utcnow_naive() - timedelta(days=days)

        deleted_count = (
            db.query(Session)
            .filter(
                Session.archived == True,
                Session.last_accessed < cutoff_date,
                Session.is_important == False,
            )
            .delete()
        )

        return deleted_count


def get_session_stats():
    """Get database statistics"""
    with get_db_session() as db:
        stats = {
            "total_sessions": db.query(Session).count(),
            "active_sessions": db.query(Session).filter(Session.archived == False).count(),
            "archived_sessions": db.query(Session).filter(Session.archived == True).count(),
            "total_messages": db.query(ChatMessage).count(),
        }
        return stats


def get_detailed_stats():
    """Get comprehensive database statistics including file size"""
    stats = get_session_stats()  # Use existing function

    # Add database file size
    db_size_mb = 0.0
    if "sqlite" in DATABASE_URL:
        db_path = DATABASE_URL.replace("sqlite:///", "")
        if not os.path.isabs(db_path):
            db_path = os.path.abspath(db_path)

        if os.path.exists(db_path):
            db_size = os.path.getsize(db_path)
            db_size_mb = round(db_size / (1024 * 1024), 2)

    stats["database_size_mb"] = db_size_mb
    return stats


def update_session_last_accessed(session_id: str):
    """Update the last_accessed timestamp for a session"""
    with get_db_session() as db:
        db_session = db.query(Session).filter(Session.id == session_id).first()
        if db_session:
            db_session.last_accessed = utcnow_naive()
            db.commit()
            return True
    return False


def get_session_mode(session_id: str):
    """Return a session's persisted `mode`, or None if unset/unknown.

    Best-effort: never raises (returns None on any DB error) so callers on hot
    request paths needn't guard it. Routed through get_db_session() so the
    connection is always returned to the pool."""
    try:
        with get_db_session() as db:
            return db.query(Session.mode).filter(Session.id == session_id).scalar()
    except Exception:
        logger.warning("Failed to read mode for session %s", session_id)
        return None


def set_session_mode(session_id: str, mode: str) -> bool:
    """Persist a session's `mode`. Best-effort: never raises, returns success.

    Routed through get_db_session() so a failure mid-write (e.g. a SQLite
    'database is locked' under concurrent streams) still returns the connection
    to the pool instead of leaking it — repeated leaks would exhaust it."""
    try:
        with get_db_session() as db:
            db.query(Session).filter(Session.id == session_id).update({"mode": mode})
        return True
    except Exception:
        logger.warning("Failed to persist mode %r for session %s", mode, session_id)
        return False


def get_session_by_id(session_id: str):
    """Get a session by ID"""
    with get_db_session() as db:
        return db.query(Session).filter(Session.id == session_id).first()


def get_upcoming_events(owner, horizon_days: int = 60, limit: int = 40):
    """Upcoming, non-cancelled events as {uid, title, start} dicts, soonest first.

    owner=None means NO owner scoping (single-user / legacy). Multi-user callers
    MUST pass the owning username — otherwise they read every tenant's events.
    The autonomous email->calendar pass relies on this to avoid disclosing (and
    acting on) other users' calendars."""
    from datetime import timedelta

    now = utcnow_naive()
    with get_db_session() as db:
        q = (
            db.query(CalendarEvent)
            .join(CalendarCal)
            .filter(
                CalendarEvent.dtstart >= now,
                CalendarEvent.dtstart <= now + timedelta(days=horizon_days),
                CalendarEvent.status != "cancelled",
            )
        )
        if owner is not None:
            q = q.filter(CalendarCal.owner == owner)
        return [
            {
                "uid": e.uid,
                "title": e.summary or "",
                "start": e.dtstart.isoformat() if e.dtstart else "",
            }
            for e in q.order_by(CalendarEvent.dtstart).limit(limit).all()
        ]


def archive_session(session_id: str):
    """Archive a session"""
    with get_db_session() as db:
        session = db.query(Session).filter(Session.id == session_id).first()
        if session:
            session.archived = True
            db.commit()
            return True
    return False


# Initialize the database by creating all tables


init_db()
