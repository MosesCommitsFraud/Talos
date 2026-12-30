"""History routes — session history, truncation, fork, conversation topics."""

import asyncio
import json
import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request

from core.database import ChatMessage as DbChatMessage
from core.database import GalleryImage, SessionLocal
from core.database import Session as DbSession
from core.models import ChatMessage
from routes.session_routes import (
    _message_role,
    _message_text,
    _reject_compact_during_active_run,
    _session_read_access,
    _verify_session_owner,
)
from src.projects import project_of_session
from src.sandbox_client import fork_workspace
from src.session_fork import fork_session_records
from src.topic_analyzer import analyze_topics

logger = logging.getLogger(__name__)


def _attachment_suffix(text: str) -> str:
    """Return hidden attachment context from an existing user message."""
    if not isinstance(text, str) or not text:
        return ""
    markers = (
        "\n\n[Attachment file available to tools:",
        "\n\n[Image:",
        "\n\n[Image attached:",
        "\n\n=== File:",
        "\n\n[PDF content]:",
        "\n\n[Attached document:",
        "\n\n[Attached non-text file]",
    )
    positions = [text.find(marker) for marker in markers if text.find(marker) >= 0]
    return text[min(positions) :] if positions else ""


def _merge_edited_attachment_content(existing, edited_text: str):
    """Edit only the user-visible text while preserving attachment payloads."""
    if isinstance(existing, list):
        merged = []
        replaced_text = False
        for part in existing:
            if isinstance(part, dict) and part.get("type") == "text" and not replaced_text:
                old_text = part.get("text") or ""
                new_part = dict(part)
                new_part["text"] = edited_text + _attachment_suffix(old_text)
                merged.append(new_part)
                replaced_text = True
            else:
                merged.append(part)
        if not replaced_text:
            merged.insert(0, {"type": "text", "text": edited_text})
        return merged
    return edited_text + _attachment_suffix(existing if isinstance(existing, str) else "")


def _merge_continue_rows_to_delete(db_messages, db1, db2):
    """DB rows to delete when merging the last two assistant messages.

    Always the second assistant message (db2), plus ONLY the single
    intervening "continue" user message (the one carrying "previous response
    was interrupted") — matching the in-memory merge. The previous code
    deleted the whole index range between the two assistant rows, destroying
    any tool/system/user messages in between and desyncing the DB from the
    in-memory history.
    """
    to_delete = [db2]
    i1 = next((i for i, m in enumerate(db_messages) if m is db1), None)
    i2 = next((i for i, m in enumerate(db_messages) if m is db2), None)
    if i1 is not None and i2 is not None and i2 - 1 > i1:
        between = db_messages[i2 - 1]
        if getattr(between, "role", "") == "user" and "previous response was interrupted" in (
            getattr(between, "content", "") or ""
        ):
            to_delete.append(between)
    return to_delete


def _text_for_client(content: Any) -> Any:
    """The text of a message, without the images sent along to the model.

    For a model that sees images, a user message is stored as a list of parts
    with each image inline as base64. The web UI expects text, and shows the
    images from the message's attachments.
    """
    if not isinstance(content, list):
        return content
    return "\n".join(
        str(part.get("text") or "")
        for part in content
        if isinstance(part, dict) and part.get("type") == "text"
    ).strip()


def _without_deleted_images(history: list, session_id: str) -> list:
    """Drop generated images the user deleted (Artifacts page) from the tool
    events of a chat's history, so the chat stops showing them. The stored
    history is untouched — entries are copied where they change."""
    db = SessionLocal()
    try:
        rows = (
            db.query(GalleryImage.id, GalleryImage.filename)
            .filter(GalleryImage.session_id == session_id, GalleryImage.is_active == False)  # noqa: E712
            .all()
        )
    finally:
        db.close()
    if not rows:
        return history
    ids = {r.id for r in rows}
    urls = {f"/api/generated-image/{r.filename}" for r in rows}

    def _deleted(ev: dict) -> bool:
        return ev.get("image_id") in ids or ev.get("image_url") in urls

    out = []
    for entry in history:
        meta = entry.get("metadata") or {}
        events = meta.get("tool_events")
        if isinstance(events, list) and any(isinstance(e, dict) and _deleted(e) for e in events):
            image_keys = (
                "image_url",
                "image_id",
                "image_prompt",
                "image_model",
                "image_size",
                "image_quality",
            )
            events = [
                {k: v for k, v in e.items() if k not in image_keys}
                if isinstance(e, dict) and _deleted(e)
                else e
                for e in events
            ]
            entry = {**entry, "metadata": {**meta, "tool_events": events}}
        out.append(entry)
    return out


def _chapter_text(raw: Any) -> str:
    """The readable text of a stored message; multimodal content is a JSON list."""
    text = raw if isinstance(raw, str) else ""
    if text.startswith("[{"):
        try:
            parts = json.loads(text)
        except ValueError:
            return text
        if isinstance(parts, list):
            return " ".join(
                str(part.get("text", ""))
                for part in parts
                if isinstance(part, dict) and part.get("type") == "text"
            )
    return text


def _store_chapter(session, session_id: str, msg_id: str, title: Optional[str]) -> bool:
    """Write a message's chapter, or drop it with None, in the database and in the
    loaded history. Returns False when the message does not exist."""
    db = SessionLocal()
    try:
        row = (
            db.query(DbChatMessage)
            .filter(DbChatMessage.id == msg_id, DbChatMessage.session_id == session_id)
            .first()
        )
        if row is None:
            return False
        try:
            meta = json.loads(row.meta_data) if row.meta_data else {}
        except ValueError:
            meta = {}
        if title is None:
            meta.pop("chapter", None)
        else:
            meta["chapter"] = {"title": title}
        row.meta_data = json.dumps(meta)
        db.commit()
    finally:
        db.close()
    for message in session.history:
        loaded = message.metadata if isinstance(message, ChatMessage) else message.get("metadata")
        if isinstance(loaded, dict) and loaded.get("_db_id") == msg_id:
            if title is None:
                loaded.pop("chapter", None)
            else:
                loaded["chapter"] = {"title": title}
            break
    return True


def setup_history_routes(session_manager) -> APIRouter:
    router = APIRouter(tags=["history"])

    # Not async: it reads the database, and a long chat takes a while to put together.
    @router.get("/api/history/{session_id}")
    def get_session_history(request: Request, session_id: str) -> Dict[str, Any]:
        read_only = _session_read_access(request, session_id)
        try:
            session = session_manager.get_session(session_id)
        except KeyError:
            raise HTTPException(404, f"Session '{session_id}' not found")

        history_dict = []
        for msg in session.history:
            if isinstance(msg, ChatMessage):
                # Skip hidden messages (e.g. compaction summaries for AI context)
                if msg.metadata and msg.metadata.get("hidden"):
                    continue
                history_dict.append(msg.to_dict())  # leaves out the server-side `_wire`
            elif isinstance(msg, dict):
                if msg.get("metadata", {}).get("hidden"):
                    continue
                entry = {
                    "role": msg.get("role", ""),
                    "content": msg.get("content", ""),
                }
                if msg.get("metadata"):
                    entry["metadata"] = {k: v for k, v in msg["metadata"].items() if k != "_wire"}
                history_dict.append(entry)

        # Fallback: load from DB if in-memory is empty
        if not history_dict:
            db = SessionLocal()
            try:
                db_messages = (
                    db.query(DbChatMessage)
                    .filter(DbChatMessage.session_id == session_id)
                    .order_by(DbChatMessage.timestamp)
                    .all()
                )
                import json as _json

                db_history = []
                for m in db_messages:
                    entry = {"role": m.role, "content": m.content}
                    meta = {}
                    if m.meta_data:
                        try:
                            meta = _json.loads(m.meta_data) or {}
                        except (json.JSONDecodeError, ValueError):
                            meta = {}
                    if m.timestamp and "timestamp" not in meta:
                        meta["timestamp"] = m.timestamp.isoformat() + "Z"
                    meta.setdefault("_db_id", m.id)
                    if meta:
                        entry["metadata"] = meta
                    db_history.append(entry)
                if db_history:
                    # Rebuild in-memory history from the full set so hidden
                    # messages (e.g. compaction summaries) are kept for AI context.
                    session.history = [
                        ChatMessage(
                            role=m["role"], content=m["content"], metadata=m.get("metadata")
                        )
                        for m in db_history
                    ]
                # Response excludes hidden messages, matching the in-memory path.
                history_dict = [
                    {
                        **m,
                        # The verbatim turn record stays server-side (LLM path only).
                        "metadata": {
                            k: v for k, v in (m.get("metadata") or {}).items() if k != "_wire"
                        },
                    }
                    for m in db_history
                    if not (m.get("metadata") or {}).get("hidden")
                ]
            except Exception as e:
                logger.error(f"DB fallback failed for {session_id}: {e}")
            finally:
                db.close()

        for entry in history_dict:
            entry["content"] = _text_for_client(entry.get("content"))

        return {
            "history": _without_deleted_images(history_dict, session_id),
            "model": session.model,
            "endpoint_url": session.endpoint_url,
            "name": session.name,
            # Someone else's chat in a shared project: theirs to write in.
            "read_only": read_only,
            "owner": getattr(session, "owner", None),
            "project_id": project_of_session(session_id),
        }

    @router.post("/api/session/{session_id}/truncate")
    async def truncate_session(request: Request, session_id: str):
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            keep_count = body.get("keep_count", 0)
            result = session_manager.truncate_messages(session_id, keep_count)
            return {"status": "ok", "kept": keep_count, "truncated": result}
        except KeyError:
            raise HTTPException(404, "Session not found")
        except Exception as e:
            logger.error(f"Truncate error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/message")
    async def add_message(request: Request, session_id: str):
        """Add a message to a session (for slash command persistence)."""
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            role = body.get("role", "assistant")
            content = body.get("content", "")
            if not content:
                raise HTTPException(400, "content is required")
            msg = ChatMessage(role=role, content=content, metadata=body.get("metadata"))
            session_manager.add_message(session_id, msg)
            return {"status": "ok"}
        except KeyError:
            raise HTTPException(404, "Session not found")

    @router.post("/api/session/{session_id}/delete-messages")
    async def delete_messages(request: Request, session_id: str):
        """Delete specific messages by DB ID (or legacy index)."""
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            msg_ids = body.get("msg_ids", [])
            indices = body.get("indices")  # legacy fallback

            session = session_manager.get_session(session_id)
            db = SessionLocal()
            try:
                if msg_ids:
                    # New ID-based delete
                    deleted = 0
                    for mid in msg_ids:
                        db_msg = (
                            db.query(DbChatMessage)
                            .filter(
                                DbChatMessage.id == mid,
                                DbChatMessage.session_id == session_id,
                            )
                            .first()
                        )
                        if db_msg:
                            db.delete(db_msg)
                            deleted += 1

                    # Remove from in-memory history by matching _db_id
                    def _get_db_id(m):
                        meta = (
                            m.metadata
                            if isinstance(m, ChatMessage)
                            else (m.get("metadata") if isinstance(m, dict) else None)
                        )
                        return meta.get("_db_id") if isinstance(meta, dict) else None

                    session.history = [m for m in session.history if _get_db_id(m) not in msg_ids]
                elif indices:
                    # Legacy index-based delete
                    indices = sorted(indices, reverse=True)
                    db_messages = (
                        db.query(DbChatMessage)
                        .filter(DbChatMessage.session_id == session_id)
                        .order_by(DbChatMessage.timestamp)
                        .all()
                    )

                    deleted = 0
                    for idx in indices:
                        if 0 <= idx < len(db_messages):
                            db.delete(db_messages[idx])
                            deleted += 1
                        if 0 <= idx < len(session.history):
                            session.history.pop(idx)
                else:
                    return {"status": "ok", "deleted": 0}

                session.message_count = len(session.history)
                db_session = db.query(DbSession).filter(DbSession.id == session_id).first()
                if db_session:
                    db_session.message_count = len(session.history)
                    from datetime import datetime, timezone

                    db_session.updated_at = datetime.now(timezone.utc)

                db.commit()
                return {"status": "ok", "deleted": deleted}
            finally:
                db.close()
        except KeyError:
            raise HTTPException(404, "Session not found")
        except Exception as e:
            logger.error(f"Delete messages error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/edit-message")
    async def edit_message(request: Request, session_id: str):
        """Edit the content of a message by its database ID."""
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            msg_id = body.get("msg_id")
            content = body.get("content")
            if not msg_id or content is None:
                raise HTTPException(400, "msg_id and content are required")

            session = session_manager.get_session(session_id)
            db = SessionLocal()
            try:
                db_msg = (
                    db.query(DbChatMessage)
                    .filter(
                        DbChatMessage.id == msg_id,
                        DbChatMessage.session_id == session_id,
                    )
                    .first()
                )
                if not db_msg:
                    raise HTTPException(404, "Message not found")

                existing_content = db_msg.content
                try:
                    if (
                        isinstance(existing_content, str)
                        and existing_content.startswith("[{")
                        and '"type"' in existing_content
                    ):
                        existing_content = json.loads(existing_content)
                except (json.JSONDecodeError, ValueError):
                    existing_content = db_msg.content
                updated_content = _merge_edited_attachment_content(existing_content, content)
                db_msg.content = (
                    json.dumps(updated_content)
                    if isinstance(updated_content, list)
                    else updated_content
                )
                meta = {}
                if db_msg.meta_data:
                    try:
                        meta = json.loads(db_msg.meta_data)
                    except (json.JSONDecodeError, ValueError):
                        pass
                meta["edited"] = True
                db_msg.meta_data = json.dumps(meta)

                # Update in-memory history by matching _db_id
                for hmsg in session.history:
                    hmeta = hmsg.metadata if isinstance(hmsg, ChatMessage) else hmsg.get("metadata")
                    if isinstance(hmeta, dict) and hmeta.get("_db_id") == msg_id:
                        if isinstance(hmsg, ChatMessage):
                            hmsg.content = _merge_edited_attachment_content(hmsg.content, content)
                            hmsg.metadata["edited"] = True
                        elif isinstance(hmsg, dict):
                            hmsg["content"] = _merge_edited_attachment_content(
                                hmsg.get("content"), content
                            )
                            hmsg["metadata"]["edited"] = True
                        break

                db.commit()
                return {"status": "ok"}
            finally:
                db.close()
        except KeyError:
            raise HTTPException(404, "Session not found")
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Edit message error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/mark-stopped")
    async def mark_stopped(request: Request, session_id: str):
        """Mark the last assistant message as stopped by user."""
        _verify_session_owner(request, session_id)
        try:
            session = session_manager.get_session(session_id)
            # Find last assistant message and add stopped metadata
            for msg in reversed(session.history):
                if (isinstance(msg, ChatMessage) and msg.role == "assistant") or (
                    isinstance(msg, dict) and msg.get("role") == "assistant"
                ):
                    if isinstance(msg, ChatMessage):
                        if not msg.metadata:
                            msg.metadata = {}
                        msg.metadata["stopped"] = True
                        if not msg.metadata.get("model"):
                            msg.metadata["model"] = session.model
                    else:
                        if "metadata" not in msg:
                            msg["metadata"] = {}
                        msg["metadata"]["stopped"] = True
                        if not msg["metadata"].get("model"):
                            msg["metadata"]["model"] = session.model
                    break
            # Also update in DB
            db = SessionLocal()
            try:
                import json as _json

                db_messages = (
                    db.query(DbChatMessage)
                    .filter(
                        DbChatMessage.session_id == session_id, DbChatMessage.role == "assistant"
                    )
                    .order_by(DbChatMessage.timestamp.desc())
                    .first()
                )
                if db_messages:
                    meta = {}
                    if db_messages.meta_data:
                        try:
                            meta = _json.loads(db_messages.meta_data)
                        except (json.JSONDecodeError, ValueError):
                            pass
                    meta["stopped"] = True
                    if not meta.get("model"):
                        meta["model"] = session.model
                    db_messages.meta_data = _json.dumps(meta)
                    db.commit()
            finally:
                db.close()
            session_manager.save_sessions()
            return {"status": "ok"}
        except KeyError:
            raise HTTPException(404, "Session not found")
        except Exception as e:
            logger.error(f"Mark stopped error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/update-last-meta")
    async def update_last_meta(request: Request, session_id: str):
        """Merge metadata into the last assistant message (e.g. save variants)."""
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            meta_update = body.get("metadata", {})
            session = session_manager.get_session(session_id)

            # Update in-memory
            for msg in reversed(session.history):
                if (isinstance(msg, ChatMessage) and msg.role == "assistant") or (
                    isinstance(msg, dict) and msg.get("role") == "assistant"
                ):
                    if isinstance(msg, ChatMessage):
                        if not msg.metadata:
                            msg.metadata = {}
                        msg.metadata.update(meta_update)
                    else:
                        if "metadata" not in msg:
                            msg["metadata"] = {}
                        msg["metadata"].update(meta_update)
                    break

            # Update in DB
            db = SessionLocal()
            try:
                import json as _json

                db_msg = (
                    db.query(DbChatMessage)
                    .filter(
                        DbChatMessage.session_id == session_id, DbChatMessage.role == "assistant"
                    )
                    .order_by(DbChatMessage.timestamp.desc())
                    .first()
                )
                if db_msg:
                    meta = {}
                    if db_msg.meta_data:
                        try:
                            meta = _json.loads(db_msg.meta_data)
                        except (json.JSONDecodeError, ValueError):
                            pass
                    meta.update(meta_update)
                    db_msg.meta_data = _json.dumps(meta)
                    db.commit()
            finally:
                db.close()
            session_manager.save_sessions()
            return {"status": "ok"}
        except KeyError:
            raise HTTPException(404, "Session not found")
        except Exception as e:
            logger.error(f"Update last meta error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/merge-last-assistant")
    async def merge_last_assistant(request: Request, session_id: str):
        """Merge the last two assistant messages into one (for continue)."""
        _verify_session_owner(request, session_id)
        try:
            body = await request.json()
            separator = body.get("separator", "\n\n")
            session = session_manager.get_session(session_id)

            # Find last two assistant messages in-memory
            ai_indices = []
            for i, msg in enumerate(session.history):
                role = msg.role if isinstance(msg, ChatMessage) else msg.get("role", "")
                if role == "assistant":
                    ai_indices.append(i)

            if len(ai_indices) < 2:
                return {"status": "ok", "merged": False}

            idx1, idx2 = ai_indices[-2], ai_indices[-1]
            msg1, msg2 = session.history[idx1], session.history[idx2]

            content1 = msg1.content if isinstance(msg1, ChatMessage) else msg1.get("content", "")
            content2 = msg2.content if isinstance(msg2, ChatMessage) else msg2.get("content", "")
            merged_content = content1 + separator + content2

            # Merge metadata
            meta1 = (msg1.metadata if isinstance(msg1, ChatMessage) else msg1.get("metadata")) or {}
            meta2 = (msg2.metadata if isinstance(msg2, ChatMessage) else msg2.get("metadata")) or {}
            merged_meta = {**meta1, **meta2}
            merged_meta.pop("stopped", None)  # no longer stopped after continue

            # Update first message, remove second
            if isinstance(msg1, ChatMessage):
                msg1.content = merged_content
                msg1.metadata = merged_meta
            else:
                msg1["content"] = merged_content
                msg1["metadata"] = merged_meta

            # Also remove the hidden "continue" user message between them if present
            # It's the message at idx2-1 if it's a user message with continue text
            remove_indices = [idx2]
            if idx2 - 1 > idx1:
                between = session.history[idx2 - 1]
                between_role = (
                    between.role if isinstance(between, ChatMessage) else between.get("role", "")
                )
                between_content = (
                    between.content
                    if isinstance(between, ChatMessage)
                    else between.get("content", "")
                )
                if (
                    between_role == "user"
                    and "previous response was interrupted" in between_content
                ):
                    remove_indices.insert(0, idx2 - 1)

            for ri in sorted(remove_indices, reverse=True):
                session.history.pop(ri)

            # Update DB
            db = SessionLocal()
            try:
                import json as _json

                db_messages = (
                    db.query(DbChatMessage)
                    .filter(DbChatMessage.session_id == session_id)
                    .order_by(DbChatMessage.timestamp)
                    .all()
                )
                # Find last two assistant messages in DB
                ai_db = [(i, m) for i, m in enumerate(db_messages) if m.role == "assistant"]
                if len(ai_db) >= 2:
                    (_, db1), (_, db2) = ai_db[-2], ai_db[-1]
                    db1.content = merged_content
                    db1.meta_data = _json.dumps(merged_meta)

                    # Mirror the in-memory deletion: remove the second assistant
                    # message and ONLY the "continue" user message between them
                    # (not arbitrary tool/system/user rows). The old
                    # range-delete destroyed every row between the two assistant
                    # messages, desyncing the DB from the in-memory history.
                    for _row in _merge_continue_rows_to_delete(db_messages, db1, db2):
                        db.delete(_row)

                    db.commit()
            finally:
                db.close()
            session_manager.save_sessions()
            return {"status": "ok", "merged": True}
        except KeyError:
            raise HTTPException(404, "Session not found")
        except Exception as e:
            logger.error(f"Merge assistant error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/fork")
    async def fork_session(request: Request, session_id: str):
        """Duplicate a chat with everything in it: settings, history, documents,
        images and workspace files (files stay one copy on disk, see
        src/session_fork.py). Optional JSON: `message_id` ends the copy at that
        message, or ahead of it with `before_message`; `keep_count` copies only that
        many leading messages. `files_forked` is false when the workspace could not
        be carried over, so the UI can say the fork is missing its files."""
        _verify_session_owner(request, session_id)
        try:
            try:
                body = await request.json()
            except ValueError:
                body = {}
            if not isinstance(body, dict):
                body = {}
            try:
                forked = fork_session_records(
                    session_id,
                    keep_count=body.get("keep_count"),
                    message_id=body.get("message_id"),
                    before_message=bool(body.get("before_message")),
                )
            except KeyError:
                raise HTTPException(404, "Session not found")
            files_forked = await fork_workspace(
                owner=forked["owner"], session_id=session_id, target_session_id=forked["id"]
            )
            return {
                "status": "ok",
                "id": forked["id"],
                "name": forked["name"],
                "kept": forked["message_count"],
                "files_forked": files_forked,
            }
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Fork error {session_id}: {e}")
            raise HTTPException(500, str(e))

    @router.post("/api/session/{session_id}/chapter")
    async def set_chapter(request: Request, session_id: str):
        """Make a message a chapter of its chat, titled by the utility model, or
        with `remove` stop it being one. The chapter lives in the message's metadata,
        so a fork keeps it and deleting the message takes it along. Body: {message_id,
        lang?, remove?}. Answers with the title."""
        _verify_session_owner(request, session_id)
        body = await request.json()
        msg_id = body.get("message_id")
        if not msg_id:
            raise HTTPException(400, "message_id is required")
        try:
            session = session_manager.get_session(session_id)
        except KeyError:
            raise HTTPException(404, "Session not found")
        if body.get("remove"):
            if not _store_chapter(session, session_id, msg_id, None):
                raise HTTPException(404, "Message not found")
            return {"status": "ok", "title": None}

        db = SessionLocal()
        try:
            rows = (
                db.query(DbChatMessage.id, DbChatMessage.role, DbChatMessage.content)
                .filter(DbChatMessage.session_id == session_id)
                .order_by(DbChatMessage.timestamp, DbChatMessage.id)
                .all()
            )
        finally:
            db.close()
        index = next((i for i, row in enumerate(rows) if row.id == msg_id), None)
        if index is None:
            raise HTTPException(404, "Message not found")
        asked = next((r for r in reversed(rows[:index]) if r.role == "user"), None)

        from routes.chat_helpers import generate_chapter_title

        title = await generate_chapter_title(
            session,
            _chapter_text(asked.content) if asked else "",
            _chapter_text(rows[index].content),
            lang=body.get("lang"),
        )
        # The model call can take a while; the message may be gone by now.
        if not _store_chapter(session, session_id, msg_id, title):
            raise HTTPException(404, "Message not found")
        return {"status": "ok", "title": title}

    @router.get("/api/conversations/topics")
    async def get_conversation_topics(request: Request) -> Dict[str, Any]:
        from src.auth_helpers import require_user

        user = require_user(request)
        try:
            return analyze_topics(session_manager, owner=user or None)
        except Exception as e:
            raise HTTPException(500, f"Topic analysis failed: {e}")

    @router.post("/api/session/{session_id}/compact")
    async def compact_session(request: Request, session_id: str):
        """Manually trigger context compaction for a session."""
        _verify_session_owner(request, session_id)
        try:
            session = session_manager.get_session(session_id)
        except KeyError:
            raise HTTPException(404, "Session not found")
        _reject_compact_during_active_run(session_id)

        try:
            from src.endpoint_resolver import resolve_endpoint
            from src.llm_core import llm_call_async
            from src.model_context import estimate_tokens, get_context_length

            if len(session.history) < 6:
                return {"status": "ok", "message": "Not enough messages to compact"}

            ctx_len = await asyncio.to_thread(
                get_context_length, session.endpoint_url, session.model
            )
            messages_before = session.get_context_messages()
            used_before = estimate_tokens(messages_before)
            pct_before = round((used_before / ctx_len) * 100, 1) if ctx_len else 0
            msg_count_before = len(session.history)

            # Keep only last 4 messages, summarize the rest
            keep_count = 4
            older = session.history[:-keep_count]
            recent = session.history[-keep_count:]

            # Build text to summarize
            convo_text = "\n".join(
                f"{_message_role(m).upper()}: {_message_text(m)[:2000]}" for m in older
            )

            # Use utility model if available
            util_url, util_model, util_headers = resolve_endpoint("utility")
            compact_url = util_url or session.endpoint_url
            compact_model = util_model or session.model
            compact_headers = util_headers if util_url else session.headers

            from src.context_compactor import SELF_SUMMARY_SYSTEM_PROMPT

            compaction_count = sum(
                1
                for m in session.history
                if isinstance(m, ChatMessage) and "[Conversation summary" in (m.content or "")
            )
            sys_prompt = SELF_SUMMARY_SYSTEM_PROMPT.replace("{count}", str(len(older))).replace(
                "{n}", str(compaction_count + 1)
            )
            summary = await llm_call_async(
                compact_url,
                compact_model,
                [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": convo_text},
                ],
                temperature=0.2,
                max_tokens=1024,
                headers=compact_headers,
                timeout=30,
            )

            # Replace session history: summary as system message + recent messages
            # System message holds the full summary for AI context
            system_summary = ChatMessage(
                role="system",
                content=f"[Conversation summary — {len(older)} earlier messages were compacted]\n\n{summary}",
                metadata={"compacted": True, "hidden": True},
            )
            # Visible assistant message just shows stats
            summary_msg = ChatMessage(
                role="assistant",
                content=f"**Conversation compacted** — {len(older)} messages summarized, {len(recent)} kept.",
                metadata={"compacted": True, "messages_removed": len(older)},
            )
            new_history = [system_summary, summary_msg] + list(recent)
            session.history = new_history
            session.message_count = len(session.history)
            logger.info(
                f"Compact: session {session_id} history now has {len(session.history)} messages (was {msg_count_before})"
            )

            # Update DB: delete old messages, insert summary
            db = SessionLocal()
            try:
                db_msgs = (
                    db.query(DbChatMessage)
                    .filter(DbChatMessage.session_id == session_id)
                    .order_by(DbChatMessage.timestamp)
                    .all()
                )

                # Delete all but the last keep_count
                for m in db_msgs[:-keep_count]:
                    db.delete(m)

                # Insert system summary (hidden, for AI context) and visible summary
                import json as _json
                import uuid
                from datetime import datetime, timezone

                now = datetime.now(timezone.utc)
                db_sys_summary = DbChatMessage(
                    id=str(uuid.uuid4()),
                    session_id=session_id,
                    role="system",
                    content=system_summary.content,
                    meta_data=_json.dumps(system_summary.metadata),
                    timestamp=now,
                )
                db.add(db_sys_summary)
                db_summary = DbChatMessage(
                    id=str(uuid.uuid4()),
                    session_id=session_id,
                    role="assistant",
                    content=summary_msg.content,
                    meta_data=_json.dumps(summary_msg.metadata),
                    timestamp=now,
                )
                db.add(db_summary)

                # Update session record
                db_session = db.query(DbSession).filter(DbSession.id == session_id).first()
                if db_session:
                    db_session.message_count = len(session.history)
                    db_session.updated_at = datetime.now(timezone.utc)
                db.commit()
            finally:
                db.close()

            session_manager.save_sessions()

            used_after = estimate_tokens(session.get_context_messages())
            pct_after = round((used_after / ctx_len) * 100, 1) if ctx_len else 0

            return {
                "status": "ok",
                "message": f"Compacted: {msg_count_before} msgs → {len(session.history)} msgs ({pct_before}% → {pct_after}%)",
                "before": pct_before,
                "after": pct_after,
            }

        except Exception as e:
            logger.error(f"Manual compact error {session_id}: {e}")
            raise HTTPException(500, str(e))

    return router
