"""Chat routes — /api/chat, /api/chat_stream, /api/inject_context, /api/search."""

import asyncio
import base64
import binascii
import json
import logging
import os
import re
import time
from datetime import datetime
from typing import Any, AsyncGenerator, Dict, List, Optional

from fastapi import APIRouter, Form, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import ValidationError

from core.database import ChatMessage as DBChatMessage
from core.database import Document as DBDocument
from core.database import ModelEndpoint, SessionLocal, set_session_mode
from core.database import Session as DBSession
from core.exceptions import SessionNotFoundError
from core.models import ChatMessage
from routes.chat_helpers import (
    _enforce_chat_privileges,
    append_missing_figures,
    apply_line_patches,
    attribute_rag_citations,
    auto_name_session,
    build_chat_context,
    clean_thinking_for_save,
    filter_used_rag_sources,
    needs_auto_name,
    public_rag_sources,
    resolve_session_auth,
    run_post_response_tasks,
    save_assistant_response,
    strip_unauthorized_figures,
)
from routes.document_helpers import _owner_session_filter
from routes.model_routes import _visible_models
from routes.session_routes import _verify_session_owner
from src import agent_runs
from src import citations as _citations
from src import goal_driver as _goal_driver
from src import goals as _goals
from src.agent_loop import stopped_round_messages, stream_agent_loop
from src.agent_tools import WEB_SWITCH_TOOLS
from src.auth_helpers import effective_user, get_current_user
from src.chat_helpers import coerce_message_and_session
from src.endpoint_resolver import build_chat_url
from src.endpoint_resolver import normalize_base as _normalize_base
from src.history_replay import WIRE_KEY, collect_turn_messages, make_turn_wire, stamp_answer
from src.language_guard import repair_patches as repair_language_patches
from src.llm_core import (
    llm_call_async,
    stream_llm,
)
from src.model_capabilities import EFFORT_NAME_RE
from src.monitoring import inflight as _inflight
from src.number_check import number_note
from src.prompt_security import untrusted_context_message
from src.rag_config import effective_config
from src.rag_gates import grounding_note
from src.request_models import ChatRequest
from src.usage_tracking import record_turn

logger = logging.getLogger(__name__)

# Track active streams for partial-save safety net
_active_streams: Dict[str, dict] = {}
_IMAGE_MODEL_PREFIXES = ("gpt-image", "dall-e", "chatgpt-image")


def _parse_ask_answers(raw) -> Optional[list]:
    """The question/answer pairs a message sends in reply to an ask_user card,
    as `[{"question", "answer"}]`. Display-only metadata, so anything malformed
    is dropped rather than failing the send."""
    if not raw:
        return None
    try:
        items = json.loads(str(raw))
    except (TypeError, ValueError):
        return None
    if not isinstance(items, list):
        return None
    pairs = []
    for item in items[:4]:
        if not isinstance(item, dict):
            continue
        question = str(item.get("question") or "").strip()[:500]
        answer = str(item.get("answer") or "").strip()[:2000]
        if question:
            pairs.append({"question": question, "answer": answer})
    return pairs or None


def _turn_wire_record(sess, sink, stopped: bool = False) -> Optional[Dict[str, Any]]:
    """Package the agent loop's live view of this turn for verbatim replay,
    paired with the question as stored in the session history.

    `stopped` says the turn was stopped midway. If that fell into a round's
    tool calls, the record ends with those calls and what is known of their
    results, so the next turn knows they were sent off."""
    if not sink or not sink.get("messages"):
        return None
    question = next((m for m in reversed(sess.history) if m.role == "user"), None)
    if question is None:
        return None
    from src.llm_core import passback_wanted

    # With reasoning sent back to the model, each step's reasoning is part of
    # the prompt and has to be replayed with the turn.
    keep_reasoning = passback_wanted(
        getattr(sess, "endpoint_url", "") or "", getattr(sess, "model", "") or ""
    )
    turn = collect_turn_messages(
        sink["messages"],
        sink.get("round_text") or "",
        compacted=bool(sink.get("compacted")),
        final_reasoning=(sink.get("round_reasoning") or "") if keep_reasoning else "",
        stopped_round=stopped_round_messages(sink) if stopped else None,
    )
    return make_turn_wire(
        turn, question.content, base=bool(sink.get("compacted")), keep_reasoning=keep_reasoning
    )


_AUTO_NAME_REGISTER_WAIT_S = 10  # the stream registers a moment after scheduling
_AUTO_NAME_MAX_WAIT_S = 600  # a very long agent run still gets its title eventually


async def _auto_name_for_stream(session_manager, sess, session_id: str, lang=None) -> None:
    """Generate the title of a chat that is streaming its first answer.

    A small model is asked right away, since it does not compete with the
    answer. Without one, or when it fails, the title waits for the stream to
    end: fired in parallel on the chat model, the request would take one of the
    server's few slots and its prefill while the user waits for the first token.
    """
    if await auto_name_session(session_manager, sess, lang=lang, small_only=True):
        return
    loop = asyncio.get_running_loop()
    register_by = loop.time() + _AUTO_NAME_REGISTER_WAIT_S
    while session_id not in _active_streams and loop.time() < register_by:
        await asyncio.sleep(0.5)
    give_up_at = loop.time() + _AUTO_NAME_MAX_WAIT_S
    while session_id in _active_streams and loop.time() < give_up_at:
        await asyncio.sleep(1)
    await auto_name_session(session_manager, sess, lang=lang)


def _stream_set(session_id: str, **fields) -> None:
    """Update fields on the active-stream entry for `session_id`, or
    no-op if the entry has already been popped. Using .get() avoids a
    KeyError race between `if x in d` and `d[x]["k"] = v` if a sibling
    finally pops the key in between (which becomes possible the moment
    a coroutine cancellation reaches an inner cleanup before the
    outermost cleanup runs)."""
    rec = _active_streams.get(session_id)
    if rec is None:
        return
    rec.update(fields)


def _session_url_matches_endpoint(session_url: str, endpoint_base: str) -> bool:
    if not session_url or not endpoint_base:
        return False
    sess = session_url.rstrip("/")
    base = _normalize_base(endpoint_base).rstrip("/")
    variants = {
        base,
        base + "/chat/completions",
        build_chat_url(base).rstrip("/"),
    }
    return sess in variants or sess.startswith(base + "/")


def _clear_orphaned_session_endpoint(sess, owner: str | None = None) -> bool:
    """Clear a session model if its endpoint was deleted from ModelEndpoint."""
    if not getattr(sess, "endpoint_url", ""):
        return False
    db = SessionLocal()
    try:
        q = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True)
        if owner:
            from src.auth_helpers import owner_filter

            q = owner_filter(q, ModelEndpoint, owner)
        endpoints = q.all()
        for ep in endpoints:
            if _session_url_matches_endpoint(sess.endpoint_url or "", ep.base_url or ""):
                return False
        db_session = db.query(DBSession).filter(DBSession.id == sess.id).first()
        if db_session:
            db_session.endpoint_url = ""
            db_session.model = ""
            db_session.updated_at = datetime.utcnow()
            db.commit()
        sess.endpoint_url = ""
        sess.model = ""
        sess.headers = {}
        return True
    except Exception:
        db.rollback()
        return False
    finally:
        db.close()


def _follow_session_model(sess, session_id: str, owner: str | None = None) -> str | None:
    """Move a chat onto the model its endpoint serves now, if the saved one is gone.

    When the container behind an endpoint is switched to another model, the
    chat's saved name no longer exists on the server. If the endpoint serves
    exactly one chat model, the chat continues with it (src/model_follow.py).
    Only the chat's current model changes; every earlier answer keeps the name
    of the model that wrote it in its own metadata.

    Returns the old model name when the chat was moved, else None.
    """
    old = (getattr(sess, "model", "") or "").strip()
    if not old or not getattr(sess, "endpoint_url", ""):
        return None
    try:
        from src.model_follow import endpoint_for_chat_url, follow_model

        ep = endpoint_for_chat_url(sess.endpoint_url, owner=owner)
        new = follow_model(ep, old)
    except Exception as e:
        logger.warning("Model follow check failed for %s: %s", session_id, e)
        return None
    if not new or new == old:
        return None
    db = SessionLocal()
    try:
        db_session = db.query(DBSession).filter(DBSession.id == session_id).first()
        if db_session:
            db_session.model = new
            db_session.updated_at = datetime.utcnow()
            db.commit()
    except Exception as e:
        db.rollback()
        logger.warning("Could not save followed model for %s: %s", session_id, e)
    finally:
        db.close()
    sess.model = new
    logger.info("Chat %s: endpoint no longer serves %r, continuing with %r", session_id, old, new)
    return old


def _endpoint_cache_contains_model(endpoint, model: str) -> bool:
    """Return True when a populated endpoint model cache includes ``model``.

    Empty/malformed caches are treated as unknown rather than a negative match
    so older image endpoints without cached models still work.
    """
    raw = getattr(endpoint, "cached_models", None)
    if not raw:
        return True
    try:
        models = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return True
    if not isinstance(models, list) or not models:
        return True
    wanted = (model or "").strip()
    return wanted in {str(item).strip() for item in models}


def _is_image_generation_session(sess, owner: str | None = None) -> bool:
    """Whether this chat session should bypass text chat and generate images.

    Model-name prefixes are explicit image models. Endpoint type is only used
    when the current session endpoint actually matches that image endpoint, and
    when a populated endpoint model cache includes the selected model. This
    prevents an image endpoint on the same host from misrouting ordinary text
    models into the image-generation path.
    """
    model = (getattr(sess, "model", "") or "").strip()
    if any(model.lower().startswith(prefix) for prefix in _IMAGE_MODEL_PREFIXES):
        return True

    endpoint_url = (getattr(sess, "endpoint_url", "") or "").strip()
    if not endpoint_url:
        return False

    db = SessionLocal()
    try:
        q = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True)
        if owner:
            from src.auth_helpers import owner_filter

            q = owner_filter(q, ModelEndpoint, owner)
        endpoints = q.all()
        for endpoint in endpoints:
            if (getattr(endpoint, "model_type", None) or "llm") != "image":
                continue
            if not _session_url_matches_endpoint(
                endpoint_url, getattr(endpoint, "base_url", "") or ""
            ):
                continue
            if _endpoint_cache_contains_model(endpoint, model):
                return True
    except Exception:
        return False
    finally:
        db.close()
    return False


def _recover_empty_session_model(sess, session_id: str, owner: str | None = None) -> bool:
    """Re-populate sess.model from the matching endpoint's cached models.

    Covers the window between endpoint setup and the first chat send: the
    picker showed a model in the dropdown but the session record never got
    written (Issue #587 — UI uses the cached endpoint list, not s.model).
    Without this, we'd POST the upstream with model="" and get a generic
    401/503 instead of using the model the user already picked.

    Returns True iff sess.model was repaired.
    """
    if getattr(sess, "model", None):
        return False
    db = SessionLocal()
    try:
        # Prefer the endpoint whose base URL matches the session — we know the
        # user already pointed this session at that endpoint, so its first
        # cached model is the most defensible default.
        ep = None
        if getattr(sess, "endpoint_url", ""):
            q = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True)
            if owner:
                from src.auth_helpers import owner_filter

                q = owner_filter(q, ModelEndpoint, owner)
            endpoints = q.all()
            for cand in endpoints:
                if _session_url_matches_endpoint(sess.endpoint_url or "", cand.base_url or ""):
                    ep = cand
                    break
        if not ep:
            return False
        try:
            cached = (
                json.loads(ep.cached_models)
                if isinstance(ep.cached_models, str)
                else (ep.cached_models or [])
            )
        except Exception:
            cached = []
        if not cached:
            return False
        try:
            visible = _visible_models(cached, getattr(ep, "hidden_models", None))
        except Exception:
            visible = cached
        if not visible:
            return False
        model = visible[0]
        if not isinstance(model, str) or not model.strip():
            return False
        model = model.strip()
        # Persist so the next request, websocket reconnect, or page reload
        # picks up the same model (we'd otherwise re-pick on every send
        # and silently switch on the user if the cached order shifts).
        db_session = db.query(DBSession).filter(DBSession.id == session_id).first()
        if db_session:
            db_session.model = model
            db_session.updated_at = datetime.utcnow()
            db.commit()
        sess.model = model
        logger.info(
            "Recovered empty session model for %s — picked %r from endpoint %s",
            session_id,
            model,
            ep.id,
        )
        return True
    except Exception as e:
        db.rollback()
        logger.warning("Failed to recover empty session model for %s: %s", session_id, e)
        return False
    finally:
        db.close()


def _set_user_time_from_request(request: Request) -> None:
    """Copy browser timezone headers into the per-request context.

    This is intentionally ephemeral: it is used only while building prompts
    and running tools for this request. It is not persisted or logged.
    """
    try:
        tz_offset = request.headers.get("x-tz-offset")
        tz_name = request.headers.get("x-tz-name")
        from src.user_time import clear_user_time_context, set_user_tz_name, set_user_tz_offset

        clear_user_time_context()
        if tz_offset is not None:
            set_user_tz_offset(tz_offset)
        if tz_name:
            set_user_tz_name(tz_name)
    except Exception:
        pass


def setup_chat_routes(
    session_manager,
    chat_handler,
    chat_processor,
    upload_handler,
    skills_manager=None,
) -> APIRouter:
    router = APIRouter(tags=["chat"])

    # ------------------------------------------------------------------ #
    # POST /api/chat (non-streaming)
    # ------------------------------------------------------------------ #
    @router.post("/api/chat", response_model=Dict[str, str])
    async def chat_endpoint(request: Request, chat_request: ChatRequest) -> Dict[str, str]:
        _set_user_time_from_request(request)

        message = chat_request.message
        session = chat_request.session
        att_ids = chat_request.attachments or []
        preset_id = chat_request.preset_id

        # Verify the caller owns this session before loading it.
        # Without this, any authenticated user can post into another user's chat.
        _verify_session_owner(request, session)

        try:
            sess = session_manager.get_session(session)
        except KeyError:
            raise HTTPException(404, f"Session '{session}' not found")
        owner = get_current_user(request)
        _inflight.set_request(
            owner, session, incognito=bool(getattr(chat_request, "incognito", False))
        )
        if _clear_orphaned_session_endpoint(sess, owner=owner):
            raise HTTPException(
                400, "Selected model endpoint was removed. Pick another model in Settings."
            )

        # Empty model + live endpoint = setup race (Issue #587). Repair from
        # the endpoint's cached model list before privilege checks, which
        # otherwise see "" and behave inconsistently with the allowlist.
        _recover_empty_session_model(sess, session, owner=owner)
        # Container switched to another model since this chat last ran.
        await asyncio.to_thread(_follow_session_model, sess, session, owner)
        if not getattr(sess, "model", "").strip():
            raise HTTPException(
                400,
                "No model selected for this chat. Open the model picker and choose one before sending.",
            )

        # Same allowed_models + daily-cap gate as chat_stream (mirror so the
        # non-streaming path can't be used to bypass).
        _enforce_chat_privileges(request, sess)

        # Build shared context (preset, preprocess, preface, compact)
        ctx = await build_chat_context(
            sess,
            request,
            chat_handler,
            chat_processor,
            message=message,
            session_id=session,
            preset_id=preset_id,
            att_ids=att_ids,
            llm_language=chat_request.llm_language,
        )

        # Auto-name immediately now that the user message is in history, so the
        # title is set even if the response below fails or is interrupted.
        if needs_auto_name(sess.name):
            asyncio.create_task(auto_name_session(session_manager, sess, lang=chat_request.lang))

        reply = await llm_call_async(
            sess.endpoint_url,
            sess.model,
            ctx.messages,
            headers=sess.headers,
            temperature=ctx.preset.temperature,
            max_tokens=ctx.preset.max_tokens,
            prompt_type=preset_id,
        )
        _clean_reply, _clean_md = clean_thinking_for_save(reply, {"model": sess.model})
        sess.add_message(ChatMessage("assistant", _clean_reply, metadata=_clean_md))

        from core.database import update_session_last_accessed

        update_session_last_accessed(session)
        session_manager.save_sessions()

        # Background tasks (token accounting, skills)
        # No post-response tasks here: the non-streaming path has no metrics to
        # accumulate (it never produced any), so this call was already a no-op.

        return {"response": reply}

    # ------------------------------------------------------------------ #
    # POST /api/chat_stream
    # ------------------------------------------------------------------ #
    @router.post("/api/chat_stream")
    async def chat_stream(request: Request) -> StreamingResponse:
        # Start of the wait the user sees: the metrics' first_token_path counts
        # from here (see agent_loop._first_token_path).
        _request_t0 = time.time()
        body = None
        try:
            if request.headers.get("content-type", "").startswith("application/json"):
                try:
                    body = await request.json()
                except json.JSONDecodeError as e:
                    raise HTTPException(400, f"Invalid JSON: {e}")
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(400, f"Request parsing error: {e}")

        _set_user_time_from_request(request)

        form_data = await request.form()
        message = form_data.get("message")
        session = form_data.get("session")
        attachments = form_data.get("attachments")
        preset_id = form_data.get("preset_id")
        use_rag = form_data.get("use_rag")
        compare_mode = str(form_data.get("compare_mode", "")).lower() == "true"
        incognito = str(form_data.get("incognito", "")).lower() == "true"
        use_db = str(form_data.get("use_db", "")).lower() == "true"
        from src.sql_target import sql_target

        sql_target_id = str(form_data.get("sql_target") or "").strip() or None
        if sql_target_id:
            from src.tool_implementations import _sql_connections

            ids = [str(c.get("id") or c["name"]) for c in _sql_connections()]
            if not use_db or ids.count(sql_target_id) != 1:
                raise HTTPException(400, "Selected SQL database is unavailable.")
        # Web access for this turn. Default on so an older client (or any other
        # caller) keeps whatever the admin configured; only an explicit "false"
        # — the composer's web-search toggle — withholds the web tools below.
        use_web = str(form_data.get("use_web", "true")).lower() != "false"
        # Model reasoning/thinking. Default on; only an explicit "false" disables
        # it (tells vLLM enable_thinking:false for Qwen3-style hybrid models).
        reasoning = str(form_data.get("reasoning", "true")).lower() != "false"
        # How hard it thinks when reasoning is on (`reasoning_effort`). Empty
        # means the model's own default. A well-formed level is passed on and
        # reaches the model only if the model has it (measured or pinned per
        # endpoint, llm_core._reasoning_payload_extras): some templates raise on
        # unknown values.
        reasoning_effort = str(form_data.get("reasoning_effort") or "").strip().lower()
        if not EFFORT_NAME_RE.match(reasoning_effort):
            reasoning_effort = ""
        # Single unified mode. Every request runs the full agent loop with all
        # tools available — there is no longer a chat/agent split or any intent
        # detection. `chat_mode` is kept as a constant so the few downstream
        # references (session mode persistence, build_chat_context) stay valid.
        chat_mode = "agent"
        # Workspace: confine the agent's file/shell tools to this folder. Validate
        # it's a real directory; ignore (no confinement) otherwise.
        workspace = (form_data.get("workspace") or "").strip()
        if workspace:
            _ws_real = os.path.realpath(os.path.expanduser(workspace))
            workspace = _ws_real if os.path.isdir(_ws_real) else ""
        active_doc_id = form_data.get("active_doc_id", "").strip()
        artifact_selection = None
        artifact_selection_raw = form_data.get("artifact_selection")
        if artifact_selection_raw:
            try:
                candidate = json.loads(str(artifact_selection_raw))
                target = candidate.get("target") if isinstance(candidate, dict) else None
                if not isinstance(target, dict):
                    raise ValueError("missing target")
                selected_session = str(candidate.get("sessionId") or "")
                selected_path = str(candidate.get("path") or "")
                if selected_session and selected_session != str(form_data.get("session") or ""):
                    raise ValueError("selection belongs to another session")
                if not selected_path or len(selected_path) > 1000:
                    raise ValueError("invalid artifact path")
                if "<<<" in selected_path or ">>>" in selected_path:
                    raise ValueError("artifact path contains reserved delimiters")

                def _safe_text(value, limit):
                    return str(value or "")[:limit].replace("<<<", "‹‹‹").replace(">>>", "›››")

                def _optional_positive_int(value, field):
                    if value in (None, ""):
                        return None
                    parsed = int(value)
                    if parsed < 1:
                        raise ValueError(f"invalid {field}")
                    return parsed

                raw_targets = candidate.get("targets")
                if isinstance(raw_targets, list):
                    if not raw_targets:
                        raise ValueError("selection must contain at least one target")
                    raw_target_list = raw_targets
                else:
                    raw_target_list = [target]
                quote_limit = 4000 if len(raw_target_list) == 1 else 2000

                def _sanitize_target(raw_target):
                    if not isinstance(raw_target, dict):
                        raise ValueError("invalid target")
                    quote = _safe_text(raw_target.get("quote"), quote_limit)
                    cell = _safe_text(raw_target.get("cell"), 40)
                    element = _safe_text(raw_target.get("element"), 200)
                    if not any(
                        (quote, cell, element, raw_target.get("page"), raw_target.get("slide"))
                    ):
                        raise ValueError("empty target")
                    return {
                        "type": "element" if raw_target.get("type") == "element" else "text",
                        "quote": quote,
                        "page": _optional_positive_int(raw_target.get("page"), "page"),
                        "pageEnd": _optional_positive_int(raw_target.get("pageEnd"), "pageEnd"),
                        "sheet": _safe_text(raw_target.get("sheet"), 200),
                        "cell": cell,
                        "slide": _optional_positive_int(raw_target.get("slide"), "slide"),
                        "element": element,
                    }

                targets = [_sanitize_target(item) for item in raw_target_list]
                visuals = []
                raw_visuals = candidate.get("visuals")
                if isinstance(raw_visuals, list):
                    for visual in raw_visuals[:3]:
                        if not isinstance(visual, dict):
                            continue
                        data_url = str(visual.get("dataUrl") or "")
                        prefix = next(
                            (
                                value
                                for value in ("data:image/jpeg;base64,", "data:image/png;base64,")
                                if data_url.startswith(value)
                            ),
                            None,
                        )
                        if not prefix or len(data_url) > 2_000_000:
                            continue
                        try:
                            base64.b64decode(data_url[len(prefix) :], validate=True)
                        except (ValueError, binascii.Error):
                            continue
                        visuals.append(
                            {
                                "page": _optional_positive_int(visual.get("page"), "visual page"),
                                "dataUrl": data_url,
                            }
                        )
                selected_version = _optional_positive_int(candidate.get("version"), "version")
                artifact_selection = {
                    "path": selected_path,
                    "name": _safe_text(candidate.get("name"), 300),
                    "mime": _safe_text(candidate.get("mime"), 200),
                    "kind": "",
                    "version": selected_version,
                    "target": targets[0],
                    "targets": targets,
                    "visuals": visuals,
                }
            except (TypeError, ValueError, json.JSONDecodeError) as exc:
                raise HTTPException(400, f"Invalid artifact selection: {exc}")
        logger.info(f"[doc-inject] active_doc_id={active_doc_id!r}")
        ask_answers = _parse_ask_answers(form_data.get("ask_answers"))

        try:
            # Attachment-only sends: skip the message-required check when the
            # user has attached one or more files (the attachment IS the action).
            _has_atts = bool(
                body and isinstance(body.get("attachments"), list) and body["attachments"]
            ) or bool(form_data.get("attachments"))
            message, session = coerce_message_and_session(
                body,
                message,
                session,
                session_manager,
                allow_empty=_has_atts,
            )
            # Verify ownership AFTER coerce (which may resolve a default session)
            # but BEFORE loading. Prevents cross-user session hijack.
            _verify_session_owner(request, session)
            sess = session_manager.get_session(session)
            owner = get_current_user(request)
            # Model calls of this turn (also the detached run and helper
            # calls it starts) show under this user on the monitoring page.
            _inflight.set_request(owner, session, incognito=incognito)
            if _clear_orphaned_session_endpoint(sess, owner=owner):
                raise HTTPException(
                    400, "Selected model endpoint was removed. Pick another model in Settings."
                )
            # Issue #587: picker shows a model from the endpoint cache but
            # s.model never made it onto the DB row (first-send race after
            # endpoint setup, or a previous endpoint delete/recreate). Pull
            # the first cached model off the matching endpoint so the
            # upstream isn't called with model="" (which surfaces as a
            # generic 401/503).
            _recover_empty_session_model(sess, session, owner=owner)
            # The endpoint's container was switched to another model since
            # this chat last ran: continue with the model it serves now. The
            # stream tells the page, and the answer's metrics keep the note.
            _followed_from = await asyncio.to_thread(_follow_session_model, sess, session, owner)
            if not getattr(sess, "model", "").strip():
                raise HTTPException(
                    400,
                    "No model selected for this chat. Open the model picker and choose one before sending.",
                )
        except SessionNotFoundError as e:
            raise HTTPException(404, str(e))
        except (ValueError, ValidationError):
            raise HTTPException(400, "Invalid request parameters")

        # ------------------------------------------------------------------ #
        # Privilege gates that must fire BEFORE any LLM work / token spend.
        #   1. allowed_models — reject if session.model isn't in the user's
        #      configured allowlist (empty list = "no restriction").
        #   2. max_messages_per_day — count user-role ChatMessage rows owned
        #      by this user in the last UTC day; 429 if at/over the cap.
        # Admins always have full privileges via get_privileges (returns
        # ADMIN_PRIVILEGES wholesale) so this is a no-op for them.
        _enforce_chat_privileges(request, sess)

        # A goal round: the next round of the chat's goal is asked for instead
        # of text being sent — by the page when the user starts or resumes a
        # goal, by the server itself for every round after that
        # (src/goal_driver.py). Its wording, its number and the round limit
        # come from the goal's own record (src/goals.py), never from the
        # request, and no round starts for a goal that is not running.
        goal_round = str(form_data.get("goal_round", "")).lower() == "true"
        if goal_round:
            try:
                message = _goals.begin_round(session)
            except _goals.GoalError as e:
                raise HTTPException(409, str(e))
            # From here on the server continues this goal as this user, with
            # this turn's switches.
            _goal_driver.arm(session, request, form_data, effective_user(request))

        # Ensure session has auth headers
        resolve_session_auth(sess, session, owner=get_current_user(request))

        # Deep research (composer "+" → Deep research): the turn runs as a
        # research project — plan, parallel research subagents, gap check, a
        # cited report (src/deep_research.py). Not in compare columns.
        do_research = str(form_data.get("deep_research", "")).lower() == "true" and not compare_mode

        # Persist session mode (agent > chat)
        _effective_mode = chat_mode or "chat"
        if _effective_mode in ("agent", "research", "chat"):
            set_session_mode(session, _effective_mode)

        att_ids = []
        if body and isinstance(body.get("attachments"), list):
            att_ids = [str(x) for x in body["attachments"]]
        elif attachments:
            try:
                att_ids = [str(x) for x in json.loads(attachments)]
            except Exception:
                pass

        ui_lang = (form_data.get("lang") or "").strip()
        llm_language = (form_data.get("llm_language") or "").strip()

        if artifact_selection:
            selected_path = artifact_selection["path"]
            if selected_path.startswith("document:"):
                active_doc_id = selected_path.split(":", 1)[1]
                artifact_selection["kind"] = "document"
                selection_db = SessionLocal()
                try:
                    selected_doc_query = selection_db.query(DBDocument).filter(
                        DBDocument.id == active_doc_id,
                        DBDocument.session_id == session,
                    )
                    selected_doc = _owner_session_filter(selected_doc_query, owner).first()
                    if not selected_doc:
                        raise HTTPException(404, "Selected document was not found")
                    selected_version = artifact_selection.get("version")
                    current_version = getattr(selected_doc, "version_count", None)
                    if (
                        selected_version is not None
                        and current_version is not None
                        and int(selected_version) != int(current_version)
                    ):
                        raise HTTPException(
                            409, "The selected document changed; select the target again"
                        )
                    artifact_selection["name"] = str(
                        selected_doc.title or artifact_selection.get("name") or "Document"
                    )[:300]
                finally:
                    selection_db.close()
            elif selected_path.startswith("generated-image:"):
                raise HTTPException(400, "Generated gallery images cannot be edited in place")
            else:
                from src.sandbox_client import list_artifacts

                workspace_artifacts = await list_artifacts(owner=owner, session_id=session)
                selected_artifact = next(
                    (
                        item
                        for item in workspace_artifacts
                        if str(item.get("path") or "") == selected_path
                    ),
                    None,
                )
                if not selected_artifact:
                    raise HTTPException(404, "Selected artifact was not found in this workspace")
                extension = os.path.splitext(selected_path)[1].lower()
                artifact_selection["kind"] = {
                    ".doc": "word",
                    ".docx": "word",
                    ".pdf": "pdf",
                    ".xls": "excel",
                    ".xlsx": "excel",
                    ".xlsm": "excel",
                    ".ppt": "presentation",
                    ".pptx": "presentation",
                    ".png": "image",
                    ".jpg": "image",
                    ".jpeg": "image",
                    ".gif": "image",
                    ".webp": "image",
                }.get(extension, "text")
                artifact_selection["mime"] = str(
                    selected_artifact.get("mime") or artifact_selection.get("mime") or ""
                )[:200]

        # Build shared context (stream path uses enhanced_message for context preface)
        ctx = await build_chat_context(
            sess,
            request,
            chat_handler,
            chat_processor,
            message=message,
            session_id=session,
            preset_id=preset_id,
            att_ids=att_ids,
            use_rag=use_rag,
            incognito=incognito,
            compare_mode=compare_mode,
            use_enhanced_message=True,
            # Skills index only ships when the model can actually call
            # manage_skills (agent mode). In plain chat or incognito the
            # index would be useless / unwanted noise.
            agent_mode=True,
            # Reinforce system-prompt adherence (language, no confabulated name)
            # on the latest user turn when thinking is disabled. See
            # _append_no_think_reminder.
            reasoning=reasoning,
            llm_language=llm_language,
            artifact_selection=artifact_selection,
            ask_answers=ask_answers,
        )

        # Scheduled now (the user message is in history) so the title still
        # comes when the stream fails or is interrupted.
        if not incognito and not compare_mode and needs_auto_name(sess.name):
            asyncio.create_task(_auto_name_for_stream(session_manager, sess, session, lang=ui_lang))

        _research_flags = {"do": do_research}  # Mutable container for generator scope

        # Query active document — prefer explicit ID from frontend, fall back to session lookup
        active_doc = None
        _doc_db = SessionLocal()
        try:
            if active_doc_id:
                logger.info(f"[doc-inject] active_doc_id from frontend: {active_doc_id}")
                # Scope to the caller's documents. The session and in-memory
                # fallbacks below are already owner/session-bound; this
                # explicit-id path looked up by id alone, so a user could
                # inject another user's document by passing its id.
                _doc_q = _doc_db.query(DBDocument).filter(DBDocument.id == active_doc_id)
                active_doc = _owner_session_filter(_doc_q, ctx.user).first()
                if active_doc:
                    doc_session = active_doc.session_id
                    doc_owner = getattr(active_doc, "owner", None)
                    if doc_owner and ctx.user and doc_owner != ctx.user:
                        logger.warning(
                            "[doc-inject] ignoring active_doc_id %s owned by another user",
                            active_doc_id,
                        )
                        active_doc = None
                    elif doc_session and doc_session != session:
                        logger.warning(
                            "[doc-inject] ignoring stale active_doc_id %s from session %s while in session %s",
                            active_doc_id,
                            doc_session,
                            session,
                        )
                        active_doc = None
                    else:
                        logger.info(
                            f"[doc-inject] found by ID: title={active_doc.title!r}, lang={active_doc.language!r}, is_active={active_doc.is_active}, content_len={len(active_doc.current_content or '')}"
                        )
                else:
                    logger.warning(f"[doc-inject] NOT FOUND by ID {active_doc_id}")
            if not active_doc and not (
                artifact_selection and artifact_selection["path"].startswith("document:")
            ):
                _session_doc_q = _doc_db.query(DBDocument).filter(
                    DBDocument.session_id == session, DBDocument.is_active == True
                )
                active_doc = (
                    _owner_session_filter(_session_doc_q, ctx.user)
                    .order_by(DBDocument.updated_at.desc())
                    .first()
                )
                if active_doc:
                    logger.info(
                        f"[doc-inject] found by session fallback: title={active_doc.title!r}"
                    )
            # Last resort: the document the agent itself just created/edited
            # (tracked in-memory by the tool layer). This rescues docs that
            # got orphaned from their session (session_id NULL) — otherwise
            # neither lookup above can associate them with this conversation,
            # so the agent never sees what it just wrote. Guarded so we never
            # leak a doc that belongs to a DIFFERENT session.
            if not active_doc and not (
                artifact_selection and artifact_selection["path"].startswith("document:")
            ):
                try:
                    from src.tool_implementations import get_active_document

                    _mem_id = get_active_document()
                    if _mem_id:
                        _mem_q = _doc_db.query(DBDocument).filter(DBDocument.id == _mem_id)
                        cand = _owner_session_filter(_mem_q, ctx.user).first()
                        if cand and (not cand.session_id or cand.session_id == session):
                            active_doc = cand
                            logger.info(
                                f"[doc-inject] found by in-memory active id: title={active_doc.title!r} (session_id={cand.session_id!r})"
                            )
                except Exception as _e:
                    logger.debug(f"[doc-inject] in-memory fallback failed: {_e}")
            if not active_doc:
                if artifact_selection and artifact_selection["path"].startswith("document:"):
                    raise HTTPException(404, "Selected document was not found")
                logger.info(f"[doc-inject] no active doc for session {session}")
            if active_doc:
                if artifact_selection and artifact_selection["path"].startswith("document:"):
                    selected_version = artifact_selection.get("version")
                    current_version = getattr(active_doc, "version_count", None)
                    if (
                        selected_version is not None
                        and current_version is not None
                        and int(selected_version) != int(current_version)
                    ):
                        raise HTTPException(
                            409, "The selected document changed; select the target again"
                        )
                _doc_db.expunge(active_doc)
            if artifact_selection and not artifact_selection["path"].startswith("document:"):
                active_doc = None
        except HTTPException:
            raise
        except Exception as e:
            logger.warning(f"Failed to query active document: {e}")
        finally:
            _doc_db.close()

        # Build disabled-tools set from frontend toggles + user privileges
        disabled_tools = set()
        # The shell/file/MCP/management tool groups are gated by their own
        # privileges (src/tool_security.TOOL_PRIVILEGE_GROUPS), applied in
        # src/agent_loop.py where the owner is known. They are deliberately not
        # repeated here — this block only handles the frontend toggles, the
        # coarse feature privileges, and the global admin setting below.
        # Nobody/incognito mode: deny tools that would expose the user's
        # past chats or other identity-linked data.
        if incognito:
            disabled_tools.update(
                {
                    "search_chats",  # past chat history
                    "manage_skills",  # skill presets tied to user
                    "memory",  # what the assistant remembers about the user
                }
            )

        # Web search turned off in the composer: the model answers without
        # reaching the internet for this turn.
        if not use_web:
            disabled_tools.update(WEB_SWITCH_TOOLS)

        # Enforce per-user privileges
        _privs = {}
        _user = ctx.user
        if _user and hasattr(request.app.state, "auth_manager") and request.app.state.auth_manager:
            _privs = request.app.state.auth_manager.get_privileges(_user)
        if _privs:
            # Note: the shell/file/MCP/management groups are applied in
            # src/agent_loop.py — see comment above.
            if not _privs.get("can_use_browser", True):
                disabled_tools.add("builtin_browser")
            if not _privs.get("can_use_documents", True):
                disabled_tools.update(
                    {"create_document", "edit_document", "update_document", "suggest_document"}
                )
            if not _privs.get("can_generate_images", True):
                disabled_tools.add("generate_image")
            if not _privs.get("can_manage_memory", True):
                # Legacy privilege key (kept for stored auth.json compat);
                # memory itself was removed, so this now gates skills only.
                disabled_tools.add("manage_skills")
            if not _privs.get("can_use_research", True):
                _research_flags["do"] = False
                do_research = False
            if not _privs.get("can_use_agent", True):
                # No chat/agent split anymore — this admin restriction now means
                # "withhold the heavy browser/document tools" rather than
                # flipping the request into a tool-less chat mode. The shell and
                # file tools are deliberately excluded: they have their own
                # privileges now (can_use_shell / can_use_files), so revoking
                # this one must not silently take them away too.
                disabled_tools.update(
                    {
                        "builtin_browser",
                        "create_document",
                        "edit_document",
                        "update_document",
                        "suggest_document",
                        "manage_skills",
                    }
                )
        # Global admin disabled tools
        from src.settings import get_setting

        _global_disabled = get_setting("disabled_tools", [])
        if _global_disabled and isinstance(_global_disabled, list):
            disabled_tools.update(_global_disabled)

        # Disable document tools in compare sessions — they break the pane UI
        if sess.name and sess.name.startswith("[CMP]"):
            disabled_tools.update({"create_document", "edit_document", "update_document"})

        # Compare mode: disable tools based on compare type
        if compare_mode:
            _compare_strip = {
                "create_document",
                "edit_document",
                "update_document",
                "create_session",
                "list_sessions",
                "send_to_session",
                "manage_session",
                "list_models",
                "generate_image",
            }
            disabled_tools.update(_compare_strip)
            # Compare has a "pure chat" sub-type (the Chat/Image columns) whose
            # whole point is raw model output with no tools. The main chat no
            # longer has a mode, but Compare still distinguishes its columns via
            # the `mode` form field: anything other than "agent" gets the full
            # compute/file/search toolset stripped so models don't run Python.
            if str(form_data.get("mode", "")).lower() != "agent":
                disabled_tools.update(
                    {
                        "bash",
                        "python",
                        "run_cell",
                        "read_file",
                        "write_file",
                        "edit_file",
                        "search_chats",
                        "web_search",
                        "web_fetch",
                        "background_task",  # spawns a whole agent turn
                    }
                )

        async def stream_with_save() -> AsyncGenerator[str, None]:
            # _effective_mode is read-only here; closure captures it from
            # the outer scope. (Was `nonlocal` but never reassigned.)

            # Register active stream for partial-save safety net
            _active_streams[session] = {
                "status": "streaming",
                "partial": "",
                "query": message,
                "is_research": do_research,
                "mode": _effective_mode,
            }

            if ctx.preprocessed.attachment_meta:
                yield f"data: {json.dumps({'type': 'attachments', 'data': ctx.preprocessed.attachment_meta})}\n\n"

            # Announce any docs auto-created during preprocess (e.g. fillable
            # PDF → editable markdown) so the editor pane switches to them
            # before the model starts streaming.
            for _opened in ctx.auto_opened_docs:
                yield (f"data: {json.dumps({'type': 'doc_update', **_opened})}\n\n")

            # RAG sources are NOT announced up front any more: they're only
            # shown once we know the model actually used that knowledge, so the
            # decision is deferred to after the answer streams (see the [DONE]
            # branch, which filters by usage and emits at the very end).

            messages = ctx.messages

            # Auto-compact notification
            if ctx.was_compacted:
                yield f"data: {json.dumps({'type': 'compacted', 'context_length': ctx.context_length})}\n\n"

            full_response = ""
            thinking_response = ""
            last_metrics = None
            _wire_sink: Dict[str, Any] = {}  # see the agent-loop branch below

            # Configured fallback chain for the default chat model. Tried in
            # order if the session's primary model fails before producing
            # output. Resolved once per request.
            try:
                from src.endpoint_resolver import resolve_chat_fallback_candidates

                _fallback_candidates = resolve_chat_fallback_candidates(owner=_user)
            except Exception:
                _fallback_candidates = []

            # Send model name early so the frontend can show it during streaming
            _model_suffix = "Deep Research" if do_research else None
            _model_info = {"type": "model_info", "model": sess.model}
            if _model_suffix:
                _model_info["suffix"] = _model_suffix
            if ctx.preset.character_name:
                _model_info["character_name"] = ctx.preset.character_name
            yield f"data: {json.dumps(_model_info)}\n\n"
            if _followed_from:
                yield f"data: {json.dumps({'type': 'model_followed', 'from': _followed_from, 'model': sess.model})}\n\n"

            if _is_image_generation_session(sess, owner=_user):
                from src.settings import get_setting

                if not get_setting("image_gen_enabled", True):
                    yield f"data: {json.dumps({'delta': 'Image generation is disabled by the administrator.'})}\n\n"
                    yield "data: [DONE]\n\n"
                    _active_streams.pop(session, None)
                    return
                from src.ai_interaction import do_generate_image

                _user_msg = message or ""
                yield f"data: {json.dumps({'type': 'tool_start', 'tool': 'generate_image', 'command': _user_msg[:100]})}\n\n"
                yield ": heartbeat\n\n"
                _img_result = await do_generate_image(
                    f"{_user_msg}\n{sess.model}", session, owner=_user
                )
                _img_output = _img_result.get("results", _img_result.get("error", ""))
                _img_tool_data = {
                    "type": "tool_output",
                    "tool": "generate_image",
                    "command": _user_msg[:100],
                    "output": _img_output,
                    "exit_code": 0 if "error" not in _img_result else 1,
                }
                for _k in (
                    "image_url",
                    "image_id",
                    "image_prompt",
                    "image_model",
                    "image_size",
                    "image_quality",
                ):
                    if _k in _img_result:
                        _img_tool_data[_k] = _img_result[_k]
                yield f"data: {json.dumps(_img_tool_data)}\n\n"
                _desc = _img_result.get(
                    "results", _img_result.get("error", "Image generation complete")
                )
                full_response = _desc
                yield f"data: {json.dumps({'delta': _desc})}\n\n"
                # Save to session history
                if not incognito:
                    _ev = {
                        "round": 1,
                        "tool": "generate_image",
                        "command": _user_msg[:100],
                        "output": _img_output,
                        "exit_code": 0 if "error" not in _img_result else 1,
                    }
                    for _ek in (
                        "image_url",
                        "image_id",
                        "image_prompt",
                        "image_model",
                        "image_size",
                        "image_quality",
                    ):
                        if _img_result.get(_ek):
                            _ev[_ek] = _img_result[_ek]
                    sess.add_message(
                        ChatMessage(
                            "assistant",
                            full_response,
                            metadata={"tool_events": [_ev], "model": sess.model},
                        )
                    )
                    session_manager.save_sessions()
                yield f"data: {json.dumps({'type': 'metrics', 'data': {'total_time': 0}})}\n\n"
                yield "data: [DONE]\n\n"
                _active_streams.pop(session, None)
                return
            else:
                # ── Unified path: full agent loop with all tools ──
                _agent_rounds = 0
                _asked_user = False  # the turn ended on an ask_user question
                _answered_by = None  # set if the selected model failed and a fallback answered
                # Live view of this turn's messages as sent, kept current by the
                # agent loop — stored with the answer for verbatim replay
                # (src/history_replay.py), also when the stream is stopped.
                _wire_sink = {}
                # Auto-injected knowledge is already numbered; announce it
                # before the first token so its "[n]" markers render as chips
                # while the answer streams.
                _initial_cit = _citations.entries(session)
                if _initial_cit:
                    yield f"data: {json.dumps({'type': 'citations', 'data': _initial_cit})}\n\n"
                try:
                    from src.settings import get_setting

                    _tool_budget = int(get_setting("agent_max_tool_calls", 0))
                    # Per-message round cap from settings, 0 = no cap (the
                    # default). Clamped defensively in case settings.json was
                    # hand-edited to a bad value.
                    try:
                        _max_rounds = int(get_setting("agent_max_rounds", 0) or 0)
                    except (TypeError, ValueError):
                        _max_rounds = 0
                    _max_rounds = max(0, min(_max_rounds, 1000))

                    _max_tokens = ctx.preset.max_tokens
                    if do_research:
                        from src import deep_research as _deep_research

                        _max_rounds, _max_tokens = _deep_research.turn_budget(
                            _max_rounds, _max_tokens
                        )

                    async for chunk in stream_agent_loop(
                        sess.endpoint_url,
                        sess.model,
                        messages,
                        headers=sess.headers,
                        temperature=ctx.preset.temperature,
                        max_tokens=_max_tokens,
                        prompt_type=preset_id,
                        max_tool_calls=_tool_budget,
                        max_rounds=_max_rounds,
                        context_length=ctx.context_length,
                        active_document=active_doc,
                        artifact_selection=artifact_selection,
                        session_id=session,
                        disabled_tools=disabled_tools if disabled_tools else None,
                        owner=_user,
                        fallbacks=_fallback_candidates,
                        workspace=workspace or None,
                        force_db=use_db,
                        use_rag=str(use_rag).lower() == "true",
                        reasoning=reasoning,
                        reasoning_effort=reasoning_effort,
                        wire_sink=_wire_sink,
                        deep_research=do_research,
                        inbox=lambda: agent_runs.take_queued(session),
                        request_started_at=_request_t0,
                    ):
                        if chunk.startswith("data: ") and not chunk.startswith("data: [DONE]"):
                            try:
                                data = json.loads(chunk[6:])
                                if "delta" in data:
                                    # Reasoning tokens arrive flagged thinking:true.
                                    # Forward them for the live indicator, but keep
                                    # them out of the saved reply (same as chat mode).
                                    if data.get("thinking"):
                                        thinking_response += data["delta"]
                                    else:
                                        full_response += data["delta"]
                                        _stream_set(session, partial=full_response)
                                    yield chunk
                                elif data.get("type") in (
                                    "tool_start",
                                    "tool_output",
                                    "agent_step",
                                    "doc_stream_open",
                                    "doc_stream_delta",
                                    # An interactive answer being written
                                    # (src/interactive_ui.UiStream).
                                    "ui_stream_open",
                                    "ui_stream_delta",
                                    "doc_update",
                                    "doc_suggestions",
                                    "rounds_exhausted",
                                    "agent_stalled",
                                    "budget_exceeded",
                                    "output_truncated",
                                    "context_overflow",
                                    # Mid-turn: the conversation was summarized
                                    # to fit, or a queued message was taken in.
                                    "compacted",
                                    "queued_message",
                                    "ask_user",
                                    "plan_update",
                                    "citations",
                                ):
                                    if data.get("type") == "agent_step":
                                        _agent_rounds = max(_agent_rounds, data.get("round", 1))
                                    elif data.get("type") == "ask_user":
                                        _asked_user = True
                                    yield chunk
                                elif data.get("type") == "rag_sources_partial":
                                    # search_knowledge retrieved mid-turn. Merge
                                    # into the turn's sources (deduped by _id) so
                                    # the post-generation citation/figure guards
                                    # below see tool-retrieved knowledge exactly
                                    # like auto-injected knowledge. Not forwarded
                                    # to the client — the filtered `rag_sources`
                                    # event after generation is the one the UI
                                    # renders, so a chunk the answer never used
                                    # doesn't become a citation chip.
                                    _seen_src = {
                                        s.get("_id") for s in ctx.rag_sources if s.get("_id")
                                    }
                                    for _s in data.get("data") or []:
                                        if _s.get("_id") and _s["_id"] in _seen_src:
                                            continue
                                        ctx.rag_sources.append(_s)
                                        if _s.get("_id"):
                                            _seen_src.add(_s["_id"])
                                elif data.get("type") == "fallback":
                                    # Selected model failed; a fallback answered.
                                    # Forward the notice and remember the real
                                    # model so metrics reflect it, not the masked
                                    # selected model.
                                    _answered_by = data.get("answered_by") or _answered_by
                                    yield chunk
                                elif data.get("type") == "metrics":
                                    last_metrics = data.get("data", {})
                                    last_metrics["model"] = _answered_by or sess.model
                                    if _followed_from:
                                        last_metrics["model_followed_from"] = _followed_from
                                    # Time before the agent loop started (RAG
                                    # retrieval, query rewrite, compaction) — the
                                    # loop's time_to_first_token starts after it.
                                    last_metrics["context_build_s"] = round(ctx.build_seconds, 2)
                                    yield f"data: {json.dumps({'type': 'metrics', 'data': last_metrics})}\n\n"
                            except json.JSONDecodeError:
                                yield chunk
                        elif chunk.startswith("event: "):
                            yield chunk
                        elif chunk == "data: [DONE]\n\n":
                            if (
                                full_response
                                or thinking_response
                                or (last_metrics and last_metrics.get("tool_events"))
                            ):
                                if thinking_response.strip():
                                    last_metrics = dict(last_metrics or {})
                                    last_metrics["thinking"] = thinking_response.strip()
                                # Drop fabricated figure URLs and retrieved
                                # document figures whose exact text anchor is not
                                # reflected in the final prose. Retrieval/pixel
                                # gating alone is intentionally insufficient:
                                # broad queries can expose a real but irrelevant
                                # screenshot that the model elects to embed.
                                _pre_strip = full_response
                                full_response = strip_unauthorized_figures(
                                    full_response, ctx.rag_sources
                                )
                                if full_response != _pre_strip:
                                    # The stripped image markdown already streamed
                                    # to the client as deltas — without this event
                                    # the vetoed figure stays visible until reload
                                    # while the saved message (and the source
                                    # chips) no longer contain it.
                                    yield f"data: {json.dumps({'type': 'content_final', 'content': full_response})}\n\n"
                                # Backstop: the model is told to embed retrieved
                                # figures but small models skip it unreliably —
                                # append the figure server-side when the answer
                                # used a source that has one (see
                                # append_missing_figures). Streamed as a late
                                # delta so the client shows what gets saved.
                                _extra_fig = append_missing_figures(full_response, ctx.rag_sources)
                                if _extra_fig:
                                    full_response += _extra_fig
                                    yield f"data: {json.dumps({'delta': _extra_fig})}\n\n"
                                # Keep round_texts in sync with the post-processed
                                # answer. Multi-round (agent) turns reload from
                                # metadata.round_texts, NOT from the saved content,
                                # so any figure the server stripped here would
                                # re-appear on reload — and, worse, any figure the
                                # backstop APPENDED would be missing on reload (it
                                # lives only in full_response). Mirror both edits
                                # onto the final round's text so a reopened agent
                                # turn shows exactly the figures the live turn did.
                                _rt = (last_metrics or {}).get("round_texts")
                                if isinstance(_rt, list) and _rt:
                                    _rt[:] = [
                                        strip_unauthorized_figures(str(_t), ctx.rag_sources)
                                        for _t in _rt
                                    ]
                                    if _extra_fig:
                                        _rt[-1] = _rt[-1] + _extra_fig
                                # Words that slipped into another script ("Рот",
                                # a Chinese word mid-sentence): the helper model
                                # rewrites just those lines, see src/language_guard.
                                if full_response:
                                    _lang_patches = await asyncio.to_thread(
                                        repair_language_patches,
                                        full_response,
                                        message,
                                        _user,
                                    )
                                    if _lang_patches:
                                        full_response = apply_line_patches(
                                            full_response, _lang_patches
                                        )
                                        if isinstance(_rt, list) and _rt:
                                            _rt[:] = [
                                                apply_line_patches(str(_t), _lang_patches)
                                                for _t in _rt
                                            ]
                                        yield f"data: {json.dumps({'type': 'content_patch', 'patches': _lang_patches})}\n\n"
                                # Figures worked out from the turn's tool results
                                # (shares, factors, rankings): recomputed from the
                                # formula the model names, see src/number_check.
                                _tool_events = (last_metrics or {}).get("tool_events") or []
                                if _tool_events and full_response:
                                    _num_note = await asyncio.to_thread(
                                        number_note,
                                        effective_config(None),
                                        message,
                                        str(_rt[-1])
                                        if isinstance(_rt, list) and _rt
                                        else full_response,
                                        _tool_events,
                                        _user,
                                        (sess.endpoint_url, sess.model, sess.headers),
                                    )
                                    if _num_note:
                                        full_response += _num_note
                                        if isinstance(_rt, list) and _rt:
                                            _rt[-1] = _rt[-1] + _num_note
                                        yield f"data: {json.dumps({'delta': _num_note})}\n\n"
                                # Does the answer say more than its sources? Already
                                # streamed, so all that's left is to say so below it.
                                if ctx.rag_sources:
                                    _ground_note = await asyncio.to_thread(
                                        grounding_note,
                                        effective_config(None),
                                        message,
                                        str(_rt[-1])
                                        if isinstance(_rt, list) and _rt
                                        else full_response,
                                        ctx.rag_sources,
                                        _user,
                                        (sess.endpoint_url, sess.model, sess.headers),
                                    )
                                    if _ground_note:
                                        full_response += _ground_note
                                        if isinstance(_rt, list) and _rt:
                                            _rt[-1] = _rt[-1] + _ground_note
                                        yield f"data: {json.dumps({'delta': _ground_note})}\n\n"
                                # Decide RAG citations now that the answer exists:
                                # keep only sources the answer actually drew on,
                                # then announce them at the very end (after the
                                # text) and persist that same filtered set.
                                # A source the answer cites by number is used by
                                # definition, whatever the word-overlap heuristic says.
                                _used_raw = filter_used_rag_sources(full_response, ctx.rag_sources)
                                # The model drew on knowledge but wrote no "[n]":
                                # attribute each paragraph of the final answer to
                                # its best-matching source, so the pill still sits
                                # where the information came from.
                                _final_text = (
                                    re.sub(
                                        r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", str(_rt[-1])
                                    )
                                    if isinstance(_rt, list) and _rt
                                    else full_response
                                )
                                _cite_patches = attribute_rag_citations(_final_text, _used_raw)
                                if _cite_patches:
                                    full_response = apply_line_patches(full_response, _cite_patches)
                                    if isinstance(_rt, list) and _rt:
                                        _rt[-1] = apply_line_patches(str(_rt[-1]), _cite_patches)
                                    yield f"data: {json.dumps({'type': 'content_patch', 'patches': _cite_patches})}\n\n"
                                _cited = _citations.cited_numbers(full_response)
                                _used_raw += [
                                    s
                                    for s in ctx.rag_sources
                                    if s.get("n") in _cited and s not in _used_raw
                                ]
                                _used_rag = public_rag_sources(_used_raw)
                                _final_cit = _citations.entries(session, _cited)
                                yield f"data: {json.dumps({'type': 'citations', 'data': _final_cit, 'final': True})}\n\n"
                                if _used_rag:
                                    yield f"data: {json.dumps({'type': 'rag_sources', 'data': _used_rag})}\n\n"
                                _wire_rec = _turn_wire_record(sess, _wire_sink)
                                if _wire_rec:
                                    last_metrics = dict(last_metrics or {})
                                    last_metrics[WIRE_KEY] = _wire_rec
                                _saved_id = save_assistant_response(
                                    sess,
                                    session_manager,
                                    session,
                                    full_response,
                                    last_metrics,
                                    character_name=ctx.preset.character_name,
                                    rag_sources=_used_rag,
                                    citations=_final_cit,
                                    incognito=incognito,
                                )
                                if _saved_id:
                                    yield f"data: {json.dumps({'type': 'message_saved', 'id': _saved_id})}\n\n"
                                # Usage accounting for the admin view. The
                                # knowledge mode lives only in these request
                                # flags, so it has to be captured here — nothing
                                # downstream persists them.
                                record_turn(
                                    owner=_user,
                                    session_id=session,
                                    model=_answered_by or sess.model,
                                    metrics=last_metrics,
                                    use_rag=str(use_rag).lower() == "true",
                                    use_db=use_db,
                                    session_mode=getattr(sess, "mode", None),
                                    rounds=_agent_rounds,
                                    incognito=incognito,
                                )
                                run_post_response_tasks(session, last_metrics)
                            # The chat's goal after this turn: still running,
                            # or ended by the model's update_goal call or by
                            # how the turn ended. If it is still running, the
                            # server starts the next round (after any turn of
                            # the chat, so an answered question or a message in
                            # between does not leave the goal standing).
                            _goal_now = _goals.get(session)
                            if _goal_now:
                                if goal_round:
                                    _goal_now = _goals.settle_turn(
                                        session,
                                        stop_reason=(last_metrics or {}).get("stop_reason", ""),
                                    )
                                _goal_driver.turn_finished(session, awaiting_user=_asked_user)
                                yield f"data: {json.dumps({'type': 'goal', 'data': _goal_driver.view(_goal_now, session)})}\n\n"
                            _stream_set(session, status="done")
                            yield chunk
                except (asyncio.CancelledError, GeneratorExit):
                    # Client disconnected — save partial response. Wrap
                    # the save in its own try so an exception inside
                    # add_message / save_sessions doesn't mask the
                    # original CancelledError (which prevented the
                    # outer finally from running and left _active_streams
                    # with a stale entry).
                    try:
                        # Keep exactly what happened up to the stop, also a
                        # turn that so far only called tools and wrote no text.
                        _stopped_wire = _turn_wire_record(sess, _wire_sink, stopped=True)
                        _worked = any(
                            m.get("role") == "tool" or m.get("tool_calls")
                            for m in (_stopped_wire or {}).get("messages", [])
                        )
                        if full_response or thinking_response or _worked:
                            logger.info(
                                "Client disconnected mid-stream for session %s, saving partial response (%d chars)",
                                session,
                                len(full_response),
                            )
                            _stopped_md_base = {"stopped": True, "model": sess.model}
                            if _wire_sink.get("queued_messages"):
                                _stopped_md_base["queued_messages"] = _wire_sink["queued_messages"]
                            if thinking_response.strip():
                                _stopped_md_base["thinking"] = thinking_response.strip()
                            _stopped_content2, _stopped_md2 = clean_thinking_for_save(
                                full_response, _stopped_md_base
                            )
                            if _stopped_wire:
                                stamp_answer(_stopped_wire, _stopped_content2)
                                _stopped_md2 = {**(_stopped_md2 or {}), WIRE_KEY: _stopped_wire}
                            sess.add_message(
                                ChatMessage("assistant", _stopped_content2, metadata=_stopped_md2)
                            )
                            if not incognito:
                                session_manager.save_sessions()
                    except Exception:
                        logger.exception(
                            "Failed to save partial response on disconnect (session %s)", session
                        )
                    # Stopping a turn in a chat with a running goal pauses the
                    # goal: the user said stop, so nothing starts another round
                    # until they resume it. That holds for any turn, not just a
                    # goal round, or the server would carry on behind the stop.
                    try:
                        _goals.settle_turn(session, stopped_by_user=True)
                        _goal_driver.disarm(session)
                    except Exception:
                        logger.exception("Failed to pause the goal of session %s", session)
                    raise
                finally:
                    _active_streams.pop(session, None)

        async def _safe_stream() -> AsyncGenerator[str, None]:
            """Wrapper that guarantees _active_streams cleanup even if stream_with_save
            raises before reaching a mode-specific finally block."""
            token = sql_target.set(sql_target_id)
            try:
                async for chunk in stream_with_save():
                    yield chunk
            finally:
                sql_target.reset(token)
                _active_streams.pop(session, None)

        # Run the stream as a DETACHED background task so it survives the client
        # closing the tab / navigating away (true terminal-agent behavior). The
        # SSE response just subscribes (replay buffered output + live); dropping
        # the SSE only removes a subscriber — the run keeps going and saves the
        # assistant message on completion regardless. Reconnect via /api/chat/resume.
        agent_runs.start(session, _safe_stream())
        return StreamingResponse(agent_runs.subscribe(session), media_type="text/event-stream")

    # ------------------------------------------------------------------ #
    # GET /api/chat/resume — reconnect to a detached run that's still going
    # (e.g. after reopening a session whose agent kept running in the background)
    # ------------------------------------------------------------------ #
    @router.get("/api/chat/resume/{session_id}")
    async def chat_resume(request: Request, session_id: str) -> StreamingResponse:
        _verify_session_owner(request, session_id)
        if not agent_runs.is_active(session_id):
            raise HTTPException(404, "No active run for this session")
        return StreamingResponse(agent_runs.subscribe(session_id), media_type="text/event-stream")

    # ------------------------------------------------------------------ #
    # GET /api/chat/active_runs — which of the caller's sessions are still
    # running. A page that just (re)loaded asks this once and reattaches to
    # each via /api/chat/resume, so a refresh mid-turn resumes the live stream
    # instead of leaving the turn invisible until it finishes.
    # ------------------------------------------------------------------ #
    @router.get("/api/chat/active_runs")
    async def chat_active_runs(request: Request) -> Dict[str, Any]:
        owned = []
        elapsed: Dict[str, int] = {}
        for sid in agent_runs.active_sessions():
            try:
                _verify_session_owner(request, sid)
            except HTTPException:
                continue  # someone else's run — not visible to this caller
            owned.append(sid)
            # How long the turn has already been running, so the reattached UI
            # resumes its "working for" timer instead of restarting it at 0.
            ms = agent_runs.elapsed_ms(sid)
            if ms is not None:
                elapsed[sid] = ms
        return {"sessions": owned, "elapsed_ms": elapsed}

    # ------------------------------------------------------------------ #
    # POST /api/chat/stop — cancel a detached run (Stop button). Closing the SSE
    # no longer stops it (it's detached), so the Stop button must call this.
    # ------------------------------------------------------------------ #
    @router.post("/api/chat/stop/{session_id}")
    async def chat_stop(request: Request, session_id: str) -> Dict[str, Any]:
        _verify_session_owner(request, session_id)
        # Answers once the partial answer is saved, so what the client sends next
        # finds the interrupted turn in the history.
        stopped = await agent_runs.stop_and_wait(session_id)
        return {"stopped": stopped}

    # ------------------------------------------------------------------ #
    # POST /api/chat/queue — hand a running turn a message for its next round.
    # `queued: false` means no turn is running; the client then sends it as a
    # turn of its own, as it does with anything the turn never picked up.
    # ------------------------------------------------------------------ #
    @router.post("/api/chat/queue/{session_id}")
    async def chat_queue(request: Request, session_id: str) -> Dict[str, Any]:
        _verify_session_owner(request, session_id)
        body = await request.json()
        item_id = str(body.get("id") or "").strip()
        text = str(body.get("text") or "").strip()
        if not item_id or not text:
            raise HTTPException(400, "Queued message needs an id and text")
        return {"queued": agent_runs.enqueue(session_id, {"id": item_id, "text": text})}

    @router.delete("/api/chat/queue/{session_id}/{item_id}")
    async def chat_unqueue(request: Request, session_id: str, item_id: str) -> Dict[str, Any]:
        _verify_session_owner(request, session_id)
        return {"withdrawn": agent_runs.withdraw(session_id, item_id)}

    # ------------------------------------------------------------------ #
    # GET /api/chat/stream_status — check if a stream is active for a session
    # ------------------------------------------------------------------ #
    @router.get("/api/chat/stream_status/{session_id}")
    async def chat_stream_status(request: Request, session_id: str) -> Dict[str, Any]:
        _verify_session_owner(request, session_id)
        # A detached run can still be going even if _active_streams was popped;
        # report it as active so the client knows to reconnect via /resume.
        # Read once via .get() to avoid a KeyError race between the membership
        # check and the indexed read if a sibling stream's finally pops the
        # entry in between (same pattern _stream_set already uses).
        rec = _active_streams.get(session_id)
        if rec is None:
            if agent_runs.is_active(session_id):
                return {"status": "streaming", "detached": True}
            raise HTTPException(404, "No active stream for this session")
        return rec

    # ------------------------------------------------------------------ #
    # POST /api/inject_context
    # ------------------------------------------------------------------ #
    @router.post("/api/inject_context/{session_id}")
    async def inject_context(
        request: Request, session_id: str, context: str = Form(...)
    ) -> Dict[str, str]:
        _verify_session_owner(request, session_id)
        try:
            sess = session_manager.get_session(session_id)
            msg = untrusted_context_message(
                "injected research context", f"Research Context: {context}"
            )
            sess.add_message(ChatMessage(msg["role"], msg["content"], metadata=msg.get("metadata")))
            session_manager.save_sessions()
            return {"status": "context_injected"}
        except KeyError:
            raise HTTPException(404, "Session not found")

    # ------------------------------------------------------------------ #
    # GET /api/search — search across chat messages
    # ------------------------------------------------------------------ #
    @router.get("/api/search")
    async def search_messages(
        request: Request,
        q: str = Query("", min_length=0),
        limit: int = Query(20, ge=1, le=100),
    ) -> List[Dict[str, Any]]:
        if not q or not q.strip():
            return []

        _user = get_current_user(request)
        query_term = q.strip()
        db = SessionLocal()
        try:
            base_q = (
                db.query(DBChatMessage, DBSession.name)
                .join(DBSession, DBChatMessage.session_id == DBSession.id)
                .filter(
                    DBSession.archived == False,
                    DBChatMessage.content.ilike(f"%{query_term}%"),
                    DBChatMessage.role.in_(["user", "assistant"]),
                )
            )
            if _user:
                base_q = base_q.filter(DBSession.owner == _user)
            rows = base_q.order_by(DBChatMessage.timestamp.desc()).limit(limit).all()

            results = []
            for msg, session_name in rows:
                content = msg.content or ""
                lower_content = content.lower()
                idx = lower_content.find(query_term.lower())
                if idx == -1:
                    snippet = content[:120]
                else:
                    start = max(0, idx - 50)
                    end = min(len(content), idx + len(query_term) + 50)
                    snippet = (
                        ("..." if start > 0 else "")
                        + content[start:end]
                        + ("..." if end < len(content) else "")
                    )

                results.append(
                    {
                        "session_id": msg.session_id,
                        "session_name": session_name or "Untitled",
                        "role": msg.role,
                        "content_snippet": snippet,
                        "timestamp": msg.timestamp.isoformat() if msg.timestamp else None,
                    }
                )

            return results
        finally:
            db.close()

    # ------------------------------------------------------------------ #
    # POST /api/rewrite — lightweight rewrite of last AI message (no tools)
    # ------------------------------------------------------------------ #
    @router.post("/api/rewrite")
    async def rewrite_message(request: Request) -> StreamingResponse:
        """Rewrite the last AI message with an instruction (shorter/simpler/etc).

        Unlike the full chat pipeline, this does NOT run the agent loop or tools.
        It just asks the LLM to rewrite the given text.
        """
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(400, "Invalid JSON")

        session_id = body.get("session_id")
        original_text = body.get("original_text", "")
        instruction = body.get("instruction", "")

        if not session_id or not original_text or not instruction:
            raise HTTPException(400, "session_id, original_text, and instruction are required")

        _verify_session_owner(request, session_id)

        try:
            sess = session_manager.get_session(session_id)
        except (KeyError, SessionNotFoundError):
            raise HTTPException(404, "Session not found")

        messages = [
            {
                "role": "system",
                "content": (
                    "You are rewriting a previous response. Follow the instruction exactly. "
                    "Output ONLY the rewritten text — no preamble, no explanation, no meta-commentary. "
                    "Preserve any formatting (markdown, code blocks, lists) from the original."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"Here is the original response:\n\n{original_text}\n\n"
                    f"Instruction: {instruction}"
                ),
            },
        ]

        async def stream_rewrite() -> AsyncGenerator[str, None]:
            full_response = ""
            try:
                async for chunk in stream_llm(
                    sess.endpoint_url,
                    sess.model,
                    messages,
                    headers=sess.headers,
                    temperature=0.7,
                    # 0 = let the server decide (no cap). A hardcoded 4096 made
                    # local reasoning models (Qwen3 / R1) burn the whole budget
                    # inside <think> and emit no rewrite — the bubble just hung
                    # on "Rewriting...". Same fix as the chat max_tokens cap.
                    max_tokens=0,
                    tools=None,
                ):
                    if chunk.startswith("data: ") and not chunk.startswith("data: [DONE]"):
                        try:
                            data = json.loads(chunk[6:])
                            if "delta" in data:
                                # Forward the chunk (so the client can show a
                                # thinking indicator) but DON'T fold reasoning
                                # tokens into the saved rewrite — only real
                                # content. reasoning_content arrives flagged
                                # with thinking:true.
                                if not data.get("thinking"):
                                    full_response += data["delta"]
                                yield chunk
                        except json.JSONDecodeError:
                            yield chunk
                    elif chunk.startswith("event: "):
                        yield chunk
                    elif chunk == "data: [DONE]\n\n":
                        # Update the last assistant message in session history.
                        # Strip reasoning-model <think> blocks so the persisted
                        # rewrite is just the rewritten text, not its scratchpad.
                        from src.text_helpers import strip_thinking

                        full_response = strip_thinking(full_response).strip() or full_response
                        if full_response:
                            for msg in reversed(sess.history):
                                if (isinstance(msg, ChatMessage) and msg.role == "assistant") or (
                                    isinstance(msg, dict) and msg.get("role") == "assistant"
                                ):
                                    if isinstance(msg, ChatMessage):
                                        msg.content = full_response
                                    else:
                                        msg["content"] = full_response
                                    break
                            # Update in DB too
                            db = SessionLocal()
                            try:
                                db_msg = (
                                    db.query(DBChatMessage)
                                    .filter(
                                        DBChatMessage.session_id == session_id,
                                        DBChatMessage.role == "assistant",
                                    )
                                    .order_by(DBChatMessage.timestamp.desc())
                                    .first()
                                )
                                if db_msg:
                                    db_msg.content = full_response
                                    db.commit()
                            except Exception as e:
                                logger.warning("Failed to update rewritten message in DB: %s", e)
                                db.rollback()
                            finally:
                                db.close()
                            session_manager.save_sessions()
                        yield chunk
            except Exception as e:
                logger.error("Rewrite stream error: %s", e)
                yield f"event: error\ndata: {json.dumps({'error': str(e), 'status': 500})}\n\n"

        return StreamingResponse(stream_rewrite(), media_type="text/event-stream")

    return router
