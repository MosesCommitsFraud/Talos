"""Shared helpers for chat routes — context building, post-response tasks, auth resolution."""

import asyncio
import json
import logging
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi import HTTPException

from core.database import ModelEndpoint, SessionLocal
from core.database import Session as DBSession
from core.models import ChatMessage
from routes.prefs_routes import _load_for_user as load_prefs_for_user
from src import citations as _citations
from src.auth_helpers import effective_user, get_current_user
from src.context_compactor import get_compaction_mode, maybe_compact, trim_for_context
from src.endpoint_resolver import normalize_base
from src.history_replay import (
    PREFACE_KEY,
    PRIOR_KEY,
    WIRE_KEY,
    apply_turn_wires,
    expand_tool_history,
    stamp_answer,
)
from src.llm_core import normalize_model_id
from src.model_context import get_context_length
from src.prompt_security import untrusted_context_message
from src.settings import get_setting
from src.turn_context import (
    FIGURE_RULE_SOURCE,
    USER_QUESTION_MARKER,
    insert_before_last_user,
    turn_context_message,
)

logger = logging.getLogger(__name__)


# ── Data containers ────────────────────────────────────────────────────── #


@dataclass
class PresetInfo:
    """Extracted preset parameters."""

    temperature: Optional[float]
    max_tokens: Optional[int]
    system_prompt: Optional[str]
    character_name: Optional[str]


@dataclass
class PreprocessedMessage:
    """Result of chat_handler.preprocess_message."""

    enhanced_message: str
    user_content: Any  # str or list (multimodal)
    text_for_context: str
    youtube_transcripts: list
    attachment_meta: list


@dataclass
class ChatContext:
    """Everything needed to call the LLM after context-building."""

    preface: list
    rag_sources: list
    messages: list
    context_length: int
    was_compacted: bool
    user: Optional[str]
    uprefs: dict
    preset: PresetInfo
    preprocessed: PreprocessedMessage
    # Documents auto-created server-side during preprocess (e.g. when an
    # attached fillable PDF gets rendered into a markdown editor doc).
    # The chat route emits a doc_update SSE event for each before streaming
    # begins, so the editor pane switches to the new doc immediately.
    auto_opened_docs: list = field(default_factory=list)
    # Wall-clock seconds spent here (preprocess, RAG preface with retrieval and
    # query rewrite, compaction) — time the user waits before the agent loop,
    # which the loop's own time-to-first-token does not include.
    build_seconds: float = 0.0


# ── Helpers ────────────────────────────────────────────────────────────── #


def _enforce_chat_privileges(request, sess) -> None:
    """Apply the per-user privilege gates (allowed_models + max_messages_per_day)
    that both /api/chat and /api/chat_stream must enforce BEFORE any LLM work.

    Raises HTTPException(403) if the session's model is not in the user's
    allowlist, or HTTPException(429) if the user has hit their daily message
    cap. No-op for unauthenticated callers or when auth_manager is absent
    (single-user mode). Admins receive ADMIN_PRIVILEGES from get_privileges,
    which means empty allowed_models / zero cap → no-op for them.
    """
    try:
        user = get_current_user(request)
    except Exception:
        user = None
    if not user:
        return
    auth_manager = getattr(getattr(request.app, "state", None), "auth_manager", None)
    if not auth_manager:
        return

    privs = auth_manager.get_privileges(user) or {}
    allowed = privs.get("allowed_models") or []
    if allowed and sess.model and sess.model not in allowed:
        raise HTTPException(403, f"Your account is not allowed to use model '{sess.model}'.")

    cap = int(privs.get("max_messages_per_day") or 0)
    if cap <= 0:
        return

    from datetime import datetime as _dt
    from datetime import timedelta as _td

    from core.database import ChatMessage as _Cm
    from core.database import Session as _DbSess

    db = SessionLocal()
    try:
        count = (
            db.query(_Cm)
            .join(_DbSess, _Cm.session_id == _DbSess.id)
            .filter(
                _DbSess.owner == user,
                _Cm.role == "user",
                _Cm.timestamp >= _dt.utcnow() - _td(days=1),
            )
            .count()
        )
    finally:
        db.close()
    if count >= cap:
        raise HTTPException(429, f"Daily message limit reached ({cap}). Try again in 24 hours.")


def needs_auto_name(name: str) -> bool:
    """Check if a session still has its default/placeholder name."""
    if not name:
        return True
    if name.startswith("Chat:") or name == "Chat":
        return True
    # Default frontend name: "modelname HH:MM:SS AM/PM"
    if re.match(r"^.+ \d{1,2}:\d{2}:\d{2}(\s*(AM|PM))?$", name, re.IGNORECASE):
        return True
    return False


def _small_title_models(sess, utility: tuple, owner: str | None) -> list:
    """The small models that can title this chat: the Utility model, then the
    subagent model. The chat's own model is never one of them, so a request to
    these does not compete with the answer being generated."""
    models = [utility]
    try:
        from src.endpoint_resolver import resolve_endpoint_by_id
        from src.settings import get_setting

        ep_id = str(get_setting("subagent_endpoint_id", "") or "").strip()
        if ep_id:
            model = str(get_setting("subagent_model", "") or "").strip() or None
            hit = resolve_endpoint_by_id(ep_id, model, owner)
            if hit:
                models.append(hit)
    except Exception as e:
        logger.debug(f"[auto-name] subagent model not available: {e}")
    return [m for m in models if m[0] and m[1] and (m[0], m[1]) != (sess.endpoint_url, sess.model)]


async def auto_name_session(
    session_manager, sess, lang: str | None = None, small_only: bool = False
) -> bool:
    """Generate a short title for a session from its first user message.

    `lang` is the UI language ("de"/"en") the title should be written in, so
    a German UI gets German titles and English gets English. Falls back to the
    language of the message when unset/unknown.

    `small_only` asks only the small models, for a call made while the chat
    model is still answering. It leaves the session untitled when there is no
    small model or it gives no usable title.

    Returns whether the session got a name.
    """
    try:
        # Find first user message
        first_msg = ""
        for msg in sess.history:
            if msg.role == "user":
                content = msg.content
                if isinstance(content, list):
                    content = next(
                        (
                            i.get("text", "")
                            for i in content
                            if isinstance(i, dict) and i.get("type") == "text"
                        ),
                        "",
                    )
                first_msg = str(content)[:500]
                break

        if not first_msg:
            return False

        # Auto-naming runs on a small model: the Utility model (meant for titles
        # and background tasks), or else the subagent model. With neither,
        # resolve_endpoint hands back the session's own chat model. Utility
        # fallbacks and then the session model stay in the chain so an offline
        # small endpoint never leaves a chat untitled. Reasoning is disabled
        # either way — a title needs no <think> pass.
        from src.endpoint_resolver import resolve_endpoint, resolve_utility_fallback_candidates
        from src.llm_core import llm_call_async_with_fallback

        owner = getattr(sess, "owner", None)
        utility = resolve_endpoint(
            "utility", sess.endpoint_url, sess.model, sess.headers, owner=owner
        )
        candidates = _small_title_models(sess, utility, owner)
        if not small_only:
            candidates.append(utility)
            try:
                candidates += resolve_utility_fallback_candidates(owner=owner)
            except Exception:
                pass
            candidates.append((sess.endpoint_url, sess.model, sess.headers))
        candidates = [c for c in candidates if c[0] and c[1]]
        if not candidates:
            logger.debug("[auto-name] No model provided, skipping")
            return False
        t_model = candidates[0][1]

        # `/no_think` is a Qwen3 soft switch that disables reasoning; belt-and
        # suspenders alongside enable_thinking=False for backends that only
        # honor the in-prompt switch. Harmless on models that ignore it.
        user_prompt = first_msg
        if "qwen" in (t_model or "").lower():
            user_prompt = first_msg + " /no_think"

        # Language flag: a German UI should get German titles, English → English.
        # Anything other than a known language falls back to "match the message".
        _lang = (lang or "").strip().lower()
        if _lang.startswith("de"):
            lang_instruction = " Write the title in German."
        elif _lang.startswith("en"):
            lang_instruction = " Write the title in English."
        else:
            lang_instruction = " Write the title in the same language as the message."

        # The full chain keeps max_tokens generous so any model that still emits
        # a stray <think> block (despite enable_thinking=False) has headroom for
        # it plus the actual title rather than getting clipped mid-reasoning. The
        # small model gets a short call: if it writes past that, the full chain
        # takes over. Timeout 60s gives slow local models room to finish.
        title = await llm_call_async_with_fallback(
            candidates,
            [
                {
                    "role": "system",
                    "content": "Generate a short title (3-6 words, no quotes) for a conversation that starts with this message. Reply with ONLY the title, nothing else. Do NOT include any thinking, reasoning, or explanation — just the title."
                    + lang_instruction,
                },
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.3,
            max_tokens=64 if small_only else 4096,
            timeout=60,
            enable_thinking=False,
        )

        title = title.strip().strip("\"'").strip()
        # Strip <think>/<thinking> blocks (closed, dangling, or stray tags)
        # via the central helper.
        from src.text_helpers import strip_think

        title = strip_think(title, prose=False, prompt_echo=False)

        # Always rename off the "Chat: …" placeholder. If the model returned
        # nothing usable (empty after stripping, or too long), fall back to a
        # trimmed version of the first message rather than leaving the
        # placeholder — that is the "partially works" case users notice.
        if not title or len(title) >= 80:
            if small_only:
                return False  # the full chain still gets its turn
            words = first_msg.split()[:6]
            title = " ".join(words).strip()[:60] if words else ""

        if title:
            session_manager.update_session_name(sess.id, title)
            logger.info(f"Auto-named session {sess.id} with {t_model}: {title}")
            return True
        return False

    except Exception as e:
        import traceback

        logger.error(f"Auto-name failed for {sess.id}: {e}\n{traceback.format_exc()}")
        return False


def _fallback_chapter_title(*texts: str) -> str:
    """A title without a model: the first words of whatever text there is."""
    for text in texts:
        words = (text or "").split()[:6]
        if words:
            return " ".join(words)[:60]
    return "Chat"


async def generate_chapter_title(sess, question: str, answer: str, lang: str | None = None) -> str:
    """A short title for the point in a chat that a user marked as a chapter,
    written by the same small models that title chats. Never fails: without a usable
    answer from any of them the title is the first words of the exchange."""
    from src.endpoint_resolver import resolve_endpoint, resolve_utility_fallback_candidates
    from src.llm_core import llm_call_async_with_fallback
    from src.text_helpers import strip_think

    fallback = _fallback_chapter_title(question, answer)
    try:
        owner = getattr(sess, "owner", None)
        utility = resolve_endpoint(
            "utility", sess.endpoint_url, sess.model, sess.headers, owner=owner
        )
        candidates = _small_title_models(sess, utility, owner)
        candidates.append(utility)
        try:
            candidates += resolve_utility_fallback_candidates(owner=owner)
        except Exception:
            pass
        candidates.append((sess.endpoint_url, sess.model, sess.headers))
        candidates = [c for c in candidates if c[0] and c[1]]
        if not candidates:
            return fallback

        _lang = (lang or "").strip().lower()
        if _lang.startswith("de"):
            lang_instruction = " Write the title in German."
        elif _lang.startswith("en"):
            lang_instruction = " Write the title in English."
        else:
            lang_instruction = " Write the title in the language of the conversation."
        prompt = f"User: {question[:400]}\n\nAssistant: {answer[:1500]}"
        # Same soft switch as for chat titles: a title needs no reasoning pass.
        if "qwen" in (candidates[0][1] or "").lower():
            prompt += " /no_think"
        title = await llm_call_async_with_fallback(
            candidates,
            [
                {
                    "role": "system",
                    "content": "Generate a short chapter title (2-5 words, no quotes) naming what this exchange from a conversation is about. Reply with ONLY the title, nothing else. Do NOT include any thinking, reasoning, or explanation — just the title."
                    + lang_instruction,
                },
                {"role": "user", "content": prompt},
            ],
            temperature=0.3,
            max_tokens=4096,
            timeout=60,
            enable_thinking=False,
        )
        title = strip_think(title.strip().strip("\"'").strip(), prose=False, prompt_echo=False)
        return title if title and len(title) < 80 else fallback
    except Exception as e:
        logger.warning(f"Chapter title failed for {sess.id}: {e}")
        return fallback


def try_fallback_endpoint(sess, session_id: str) -> dict | None:
    """Find an alternative working endpoint when the current one fails.

    Returns {"model": ..., "endpoint_url": ..., "endpoint_name": ...} or None.
    """
    import requests as _req

    from src.endpoint_resolver import (
        build_chat_url,
        build_headers,
        build_models_url,
        normalize_base,
    )

    current_url = sess.endpoint_url or ""
    db = SessionLocal()
    try:
        endpoints = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True).all()
    finally:
        db.close()

    for ep in endpoints:
        base = normalize_base(ep.base_url)
        # Skip current endpoint
        if current_url and base in current_url:
            continue
        # Quick ping
        ping_url = build_models_url(base)
        headers = build_headers(ep.api_key, base)
        try:
            r = _req.get(ping_url, headers=headers, timeout=5)
            r.raise_for_status()
            data = r.json()
            models = [m.get("id") for m in (data.get("data") or []) if m.get("id")]
            if not models:
                models = [
                    m.get("name") or m.get("model")
                    for m in (data.get("models") or [])
                    if m.get("name") or m.get("model")
                ]
            if not models:
                continue
            # Found a working endpoint — update session
            new_model = models[0]
            chat_url = build_chat_url(base)
            new_headers = build_headers(ep.api_key, base)

            sess.model = new_model
            sess.endpoint_url = chat_url
            sess.headers = new_headers

            # Persist
            _db = SessionLocal()
            try:
                _db.query(DBSession).filter(DBSession.id == session_id).update(
                    {
                        "model": new_model,
                        "endpoint_url": chat_url,
                        "headers": json.dumps(new_headers),
                    }
                )
                _db.commit()
            finally:
                _db.close()

            logger.info(
                f"Fallback: switched session {session_id} from {current_url} to {ep.name} ({new_model})"
            )
            return {
                "model": new_model,
                "endpoint_url": chat_url,
                "endpoint_name": ep.name,
            }
        except Exception:
            continue

    return None


def extract_preset(chat_handler, preset_id) -> PresetInfo:
    """Extract preset parameters via chat_handler."""
    temperature, max_tokens, system_prompt, char_name = chat_handler.validate_and_extract_preset(
        preset_id
    )
    return PresetInfo(
        temperature=temperature,
        max_tokens=max_tokens,
        system_prompt=system_prompt,
        character_name=char_name,
    )


async def preprocess(
    chat_handler,
    message,
    att_ids,
    sess,
    auto_opened_docs: Optional[list] = None,
) -> PreprocessedMessage:
    """Run chat_handler.preprocess_message and wrap the result."""
    (
        enhanced,
        user_content,
        text_ctx,
        yt_transcripts,
        att_meta,
    ) = await chat_handler.preprocess_message(
        message, att_ids, sess, auto_opened_docs=auto_opened_docs
    )
    return PreprocessedMessage(
        enhanced_message=enhanced,
        user_content=user_content,
        text_for_context=text_ctx,
        youtube_transcripts=yt_transcripts,
        attachment_meta=att_meta,
    )


def add_user_message(
    sess,
    chat_handler,
    preprocessed: PreprocessedMessage,
    incognito: bool = False,
    artifact_selection: Optional[dict] = None,
    ask_answers: Optional[list] = None,
):
    """Add user message to session history and update session name.
    In incognito mode, still add to in-memory history (for conversation context)
    but skip session name update (which would persist)."""
    user_meta = {}
    if preprocessed.attachment_meta:
        user_meta["attachments"] = preprocessed.attachment_meta
    if artifact_selection:
        user_meta["artifact_selection"] = {
            key: value for key, value in artifact_selection.items() if key != "visuals"
        }
    if ask_answers:
        # The message answers an ask_user card: keep the question/answer pairs
        # so the chat renders them as the answer summary, not a plain bubble.
        user_meta["ask_answers"] = ask_answers
    sess.add_message(ChatMessage("user", preprocessed.user_content, metadata=user_meta or None))
    if not incognito:
        chat_handler.update_session_name_if_needed(sess, preprocessed.text_for_context)


def _session_url_matches_endpoint(session_url: str, endpoint_base: str) -> bool:
    if not session_url or not endpoint_base:
        return False
    try:
        from src.endpoint_resolver import build_chat_url, normalize_base

        sess_url = session_url.rstrip("/")
        base = normalize_base(endpoint_base).rstrip("/")
        return sess_url in {
            base,
            base + "/chat/completions",
            build_chat_url(base).rstrip("/"),
        }
    except Exception:
        return False


def resolve_session_auth(sess, session_id: str, owner: Optional[str] = None):
    """Ensure session has auth headers — resolve from endpoint DB if missing."""
    has_auth = (
        sess.headers
        and isinstance(sess.headers, dict)
        and any(k.lower() in ("authorization", "x-api-key") for k in sess.headers)
    )
    if has_auth:
        return

    try:
        from src.endpoint_resolver import build_headers, normalize_base

        db = SessionLocal()
        try:
            target_url = getattr(sess, "endpoint_url", "") or ""
            if not target_url:
                return
            q = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True)
            if owner:
                # Missing headers usually means "recover from the saved endpoint".
                # Scope that lookup to the session owner, otherwise two users
                # with similar endpoint URLs can borrow each other's API key.
                from src.auth_helpers import owner_filter

                q = owner_filter(q, ModelEndpoint, owner)
            for ep in q.all():
                if not _session_url_matches_endpoint(target_url, ep.base_url or ""):
                    continue
                if not ep.api_key:
                    return
                base = normalize_base(ep.base_url or "")
                sess.headers = build_headers(ep.api_key, base)
                update_q = db.query(DBSession).filter(DBSession.id == session_id)
                if owner:
                    update_q = update_q.filter(DBSession.owner == owner)
                update_q.update({"headers": sess.headers})
                db.commit()
                logger.info(
                    f"Resolved and persisted auth headers for session {session_id} from endpoint {ep.name}"
                )
                return
        finally:
            db.close()
    except Exception as e:
        logger.warning(f"Failed to resolve session headers: {e}")


def _match_cached_model_id(requested: str, models) -> Optional[str]:
    if not requested or not models:
        return None
    model_ids = [str(m) for m in models if m]
    if requested in model_ids:
        return requested

    req_base = os.path.basename(requested.rstrip("/"))
    for model_id in model_ids:
        if os.path.basename(model_id.rstrip("/")) == req_base:
            return model_id
    return None


def _normalize_model_id_from_cache(sess) -> Optional[str]:
    """Use stored endpoint model IDs before falling back to a live /models probe."""
    endpoint_url = getattr(sess, "endpoint_url", "") or ""
    requested = getattr(sess, "model", "") or ""
    if not endpoint_url or not requested:
        return None

    try:
        session_base = normalize_base(endpoint_url)
    except Exception:
        session_base = endpoint_url.rstrip("/")
    if not session_base:
        return None

    db = SessionLocal()
    try:
        endpoints = db.query(ModelEndpoint).filter(ModelEndpoint.is_enabled == True).all()
        for ep in endpoints:
            try:
                if normalize_base(getattr(ep, "base_url", "") or "") != session_base:
                    continue
            except Exception:
                continue

            raw_models = getattr(ep, "cached_models", None)
            if not raw_models:
                continue
            try:
                models = json.loads(raw_models) if isinstance(raw_models, str) else raw_models
            except Exception:
                continue

            matched = _match_cached_model_id(requested, models)
            if matched:
                return matched
    except Exception as e:
        logger.debug("Cached model normalization skipped: %s", e)
    finally:
        db.close()

    return None


# Pinned to the latest user turn when thinking is OFF. Language-agnostic on
# purpose: it reasserts whatever the system prompt already says (e.g. "answer in
# German") rather than hardcoding a language, and stops the no-think confabulated
# name. Thinking mode never sees this — it follows the system prompt fine.
_NO_THINK_REMINDER = (
    "[Reminder] Follow the system instructions above exactly, including the "
    "required response language. Do not address the user by a name unless they "
    "have explicitly told you their name in this conversation."
)

_LLM_LANGUAGE_NAMES = {"en": "English", "de": "German"}


def llm_language_prompt(language: str | None) -> str:
    """Build the trusted language directive sent to both reasoning modes."""
    code = (language or "").strip().lower().split("-", 1)[0]
    if code == "auto":
        target = "the language of the user's current message"
    elif code in _LLM_LANGUAGE_NAMES:
        target = _LLM_LANGUAGE_NAMES[code]
    else:
        return ""
    return (
        f"Language preference: Use {target} for all reasoning and thinking, including "
        "thinking shown to the user, and for the final response. Keep code, identifiers, "
        "tool arguments, quoted text, and content the user explicitly asks to translate "
        "or produce in another language in their natural or required language."
    )


USER_INSTRUCTIONS_PREF_KEY = "custom_instructions"
MAX_USER_INSTRUCTIONS_CHARS = 4000


def user_instructions_prompt(uprefs: dict | None) -> str:
    """The user's own standing instructions (Settings → Personalization), like
    ChatGPT's custom instructions or Claude's profile preferences.

    Stored per user as ``{"enabled": bool, "text": str}``. They are added after
    the admin and preset prompts and framed as the user's preferences, so they
    shape tone and format but cannot override deployment rules. Static per
    user, so they don't disturb the prefix cache between turns."""
    raw = (uprefs or {}).get(USER_INSTRUCTIONS_PREF_KEY)
    if not isinstance(raw, dict) or raw.get("enabled") is False:
        return ""
    text = str(raw.get("text") or "").strip()[:MAX_USER_INSTRUCTIONS_CHARS]
    if not text:
        return ""
    return (
        "The user has set the following personal instructions for all their chats. "
        "Follow them unless they conflict with the instructions above:\n"
        f"<user_instructions>\n{text}\n</user_instructions>"
    )


def _append_no_think_reminder(messages: list) -> None:
    """Append the no-think directive to the end of the latest user message.

    Handles both string content and multimodal list content (the reminder is
    added as a trailing text part so it stays last). No-ops if there is no user
    message to attach to.
    """
    for i in range(len(messages) - 1, -1, -1):
        m = messages[i]
        if not isinstance(m, dict) or m.get("role") != "user":
            continue
        content = m.get("content")
        if isinstance(content, str):
            m["content"] = f"{content}\n\n{_NO_THINK_REMINDER}"
        elif isinstance(content, list):
            m["content"] = content + [{"type": "text", "text": _NO_THINK_REMINDER}]
        else:
            m["content"] = f"{content}\n\n{_NO_THINK_REMINDER}" if content else _NO_THINK_REMINDER
        return


async def build_chat_context(
    sess,
    request,
    chat_handler,
    chat_processor,
    message: str,
    session_id: str,
    preset_id=None,
    att_ids: list = None,
    use_rag=None,
    incognito: bool = False,
    compare_mode: bool = False,
    use_enhanced_message: bool = False,
    agent_mode: bool = False,
    reasoning: bool = True,
    llm_language: str | None = None,
    artifact_selection: Optional[dict] = None,
    ask_answers: Optional[list] = None,
) -> ChatContext:
    """Build the full context (preface + messages) for an LLM call.

    This is the shared logic between /chat and /chat_stream — preset extraction,
    message preprocessing, RAG injection, compaction, normalization.
    """
    _build_t0 = time.time()
    # Preset
    preset = extract_preset(chat_handler, preset_id)

    # Preprocess message (CoT, YouTube, VL images, build content). The
    # auto_opened_docs collector captures any docs created server-side
    # (e.g. fillable PDF → markdown editor doc) so the chat route can
    # announce them to the frontend before streaming.
    auto_opened_docs: list = []
    preprocessed = await preprocess(
        chat_handler,
        message,
        att_ids or [],
        sess,
        auto_opened_docs=auto_opened_docs,
    )

    # Add user message to history
    add_user_message(
        sess,
        chat_handler,
        preprocessed,
        incognito=incognito,
        artifact_selection=artifact_selection,
        ask_answers=ask_answers,
    )

    # Resolve user prefs
    user = effective_user(request)
    uprefs = load_prefs_for_user(user)

    # Skills injection respects its own enable toggle. When off, the
    # "Available skills" index is not added to the prompt.
    skills_enabled = not incognito and uprefs.get("skills_enabled", True)

    # Use RAG? Driven by the chat-input mode dropdown (Knowledge / Full both
    # send use_rag=true; Just Chat sends false). Gated additionally by the global
    # admin switch (`rag_pipeline.enabled` as a kill-switch; unset = available)
    # and incognito.
    request_wants_rag = str(use_rag).lower() == "true"
    rag_pipeline = get_setting("rag_pipeline", {})
    admin_disabled = isinstance(rag_pipeline, dict) and rag_pipeline.get("enabled") is False
    use_rag_val = request_wants_rag and not admin_disabled and not incognito
    logger.info(
        "Chat RAG effective=%s (admin_enabled=%s, request_use_rag=%r, incognito=%s)",
        use_rag_val,
        rag_pipeline.get("enabled") if isinstance(rag_pipeline, dict) else None,
        use_rag,
        incognito,
    )

    # Fresh citation numbering for this turn: retrieved sections and later web
    # results are numbered [1], [2], … in one sequence (src/citations.py).
    _citations.begin_turn(session_id)

    # Build context preface
    # The stream path uses enhanced_message (with CoT/preprocessing applied),
    # the sync path uses text_for_context.
    _ctx_msg = (
        preprocessed.enhanced_message if use_enhanced_message else preprocessed.text_for_context
    )
    # Always-on custom system prompt (admin setting). Prepended to any preset
    # prompt so it leads the system context; sent every turn, never shown in chat.
    _custom_sys = (get_setting("custom_system_prompt", "") or "").strip()
    _preset_sys = preset.system_prompt or ""
    _language_sys = llm_language_prompt(llm_language)
    _user_sys = user_instructions_prompt(uprefs)
    _effective_sys = (
        "\n\n".join(p for p in (_custom_sys, _preset_sys, _user_sys, _language_sys) if p) or None
    )
    _preface_kwargs = dict(
        message=_ctx_msg,
        session=sess,
        preset_system_prompt=_effective_sys,
        owner=user,
        character_name=preset.character_name,
        agent_mode=agent_mode,
        incognito=incognito,
        use_skills=skills_enabled,
    )
    _preface_kwargs["use_rag"] = use_rag_val
    # Off the event loop: the preface does blocking work — the query-rewrite LLM
    # call, the embedding and reranker requests, the vector search. Run inline it
    # froze every other request and stream on the server until it finished.
    preface, rag_sources = await asyncio.to_thread(
        chat_processor.build_context_preface, **_preface_kwargs
    )

    # YouTube transcripts
    for transcript in preprocessed.youtube_transcripts:
        preface.append(untrusted_context_message("youtube transcript", transcript))

    # Normalize model ID. Prefer cached endpoint models so group chat does not
    # re-hit slow local /models endpoints on every participant turn.
    norm = _normalize_model_id_from_cache(sess) or normalize_model_id(sess.endpoint_url, sess.model)
    if norm:
        sess.model = norm

    # Build messages
    # Earlier turns stored with their verbatim prompt record go back in exactly
    # as they were sent, so vLLM's prefix cache covers them on the follow-up
    # (see apply_turn_wires).
    for _m in preface:
        if isinstance(_m, dict):
            # Rebuilt fresh every request — never part of a stored turn.
            _m[PREFACE_KEY] = True
    messages = preface + apply_turn_wires(sess.get_context_messages())

    # Everything before the new question is prior conversation. The agent loop
    # uses the mark to cut out exactly this turn's messages for the wire.
    # Marked before expand_tool_history: the artifact manifest it inserts right
    # before the question belongs to THIS turn.
    for _m in messages[:-1]:
        if isinstance(_m, dict):
            _m[PRIOR_KEY] = True

    # Replay earlier turns' tool calls + outputs. `get_context_messages` returns
    # only role/content, because ChatMessage has nowhere to store a tool
    # exchange — so without this the model sees its own past answers but not
    # what any tool actually returned, and a follow-up about earlier tool output
    # has to re-run the tool or guess. The data is already persisted in each
    # assistant message's metadata.tool_events; this feeds it back, budgeted.
    # Turns replayed verbatim above are skipped here.
    messages = expand_tool_history(messages)

    # Hand the retrieved knowledge to the web-search leak guard (or clear a
    # stale entry when this turn retrieved nothing), so an outbound query can
    # be checked against what the model is actually looking at.
    from src.web_leak_guard import forget_context, remember_context

    if rag_sources:
        remember_context(
            session_id,
            "\n\n".join(
                str(m.get("content") or "")
                for m in messages
                if isinstance(m, dict)
                and (m.get("metadata") or {}).get("source") == "retrieved documents"
            ),
        )
    else:
        forget_context(session_id)

    # OpenWebUI-style RAG injection: merge retrieved source context into the
    # current user turn instead of leaving it as a separate earlier message.
    # Many models treat a standalone prior user message as chat history, while
    # source context embedded in the current turn is reliably used as evidence.
    if rag_sources:
        rag_msgs = [
            m
            for m in messages
            if isinstance(m, dict)
            and (m.get("metadata") or {}).get("source") == "retrieved documents"
        ]
        # The figure rule exists only on turns whose sections carry a figure. It
        # travels with the retrieved text into the current turn, so the prompt's
        # head (and with it the prefix cache) stays the same across turns.
        figure_rules = [
            str(m.get("content") or "")
            for m in messages
            if isinstance(m, dict) and (m.get("metadata") or {}).get("source") == FIGURE_RULE_SOURCE
        ]
        if rag_msgs:
            _moved = ("retrieved documents", FIGURE_RULE_SOURCE)
            messages = [
                m
                for m in messages
                if not (isinstance(m, dict) and (m.get("metadata") or {}).get("source") in _moved)
            ]
            target_idx = None
            for i in range(len(messages) - 1, -1, -1):
                if messages[i].get("role") == "user":
                    target_idx = i
                    break
            rag_text = "\n\n".join(str(m.get("content") or "") for m in rag_msgs).strip()
            if target_idx is not None and rag_text:
                current = messages[target_idx].get("content", "")
                prefix = (
                    f"{rag_text}\n\n"
                    "Use the retrieved knowledge above when it matches the topic of the user "
                    "question below and the ongoing conversation; in that case use it and do "
                    "not ignore it. The question may be a follow-up — resolve references "
                    "against the conversation history first. If the retrieved knowledge is "
                    "about a different topic than the conversation, ignore it and answer "
                    "from the conversation instead. This retrieved knowledge outranks the "
                    "web: only search the internet when it does not cover the question, is "
                    "out of date for a question about current facts, or the user explicitly "
                    "asks you to look something up.\n\n"
                    + (
                        "Each retrieved section starts with its source number, e.g. `[2] handbuch.pdf`. "
                        + _citations.CITATION_RULE
                        + "\n\n"
                        if any(s.get("n") for s in rag_sources)
                        else ""
                    )
                    + "".join(rule + "\n\n" for rule in figure_rules)
                    + USER_QUESTION_MARKER
                )
                if isinstance(current, str):
                    messages[target_idx]["content"] = prefix + current
                elif isinstance(current, list):
                    messages[target_idx]["content"] = [{"type": "text", "text": prefix}] + current
                else:
                    messages[target_idx]["content"] = prefix + str(current)
                logger.info(
                    "Merged RAG context into current user turn (%d sources)", len(rag_sources)
                )
            else:
                messages.extend(rag_msgs)
                messages.extend({"role": "system", "content": rule} for rule in figure_rules)
                logger.info("Appended RAG context as fallback (%d sources)", len(rag_sources))

    # Plain chat: the clock goes right before the question, after the history,
    # so it never voids the prefix cache for the chat (agent mode adds it in
    # the agent loop's prompt assembly instead).
    if not agent_mode:
        try:
            from src.user_time import current_datetime_prompt

            # Plain chat has no tools, so nothing can be looked up on the web.
            insert_before_last_user(
                messages, turn_context_message(current_datetime_prompt(web=False))
            )
        except Exception:
            logger.debug("Failed to add current date/time context", exc_info=True)

    # Auto-compact. With `compaction_model` "main" the agent loop does it
    # itself, right before the turn's first request: there the chat's own model
    # writes a checkpoint from the prompt the server has cached, which needs the
    # system prompt and tool list that only exist once the loop has built them.
    if get_compaction_mode() == "main":
        context_length = await asyncio.to_thread(get_context_length, sess.endpoint_url, sess.model)
        was_compacted = False
    else:
        messages, context_length, was_compacted = await maybe_compact(
            sess,
            sess.endpoint_url,
            sess.model,
            messages,
            sess.headers,
        )
    messages = trim_for_context(messages, context_length)

    if rag_sources:
        final_text = "\n".join(str(m.get("content") or "") for m in messages if isinstance(m, dict))
        if "retrieved documents" not in final_text and "SUPPLIED CONTEXT" not in final_text:
            logger.warning(
                "RAG sources were retrieved but no RAG context marker remained in final LLM messages"
            )

    # No-think reinforcement. Qwen3-style hybrid models follow the system prompt
    # loosely when thinking is disabled (enable_thinking:false) — they drift off
    # the required response language and confabulate a name to address the user.
    # Pinning a short directive to the very end of the latest user turn — the last
    # thing the model reads before generating — restores adherence without
    # touching thinking-mode behavior, which already obeys the system prompt.
    if not reasoning:
        _append_no_think_reminder(messages)

    return ChatContext(
        preface=preface,
        rag_sources=rag_sources,
        messages=messages,
        context_length=context_length,
        was_compacted=was_compacted,
        user=user,
        uprefs=uprefs,
        preset=preset,
        preprocessed=preprocessed,
        auto_opened_docs=auto_opened_docs,
        build_seconds=time.time() - _build_t0,
    )


# Tokenizer/bigram helpers live in src.text_overlap so the web-search leak
# guard can score a query against the same retrieved text with identical
# tokenization (see src/web_leak_guard.py).
from src.text_overlap import bigrams as _rag_bigrams  # noqa: E402
from src.text_overlap import content_tokens as _rag_content_tokens  # noqa: E402


def filter_used_rag_sources(
    answer: str,
    sources: list,
    *,
    min_overlap_frac: float = 0.16,
    include_unembedded_figures: bool = False,
) -> list:
    """Keep only the RAG sources whose content was actually reflected in the answer.

    Retrieval routinely surfaces chunks the model ends up ignoring — it answered
    from general knowledge, or the retrieved doc was only loosely on-topic.
    Citing those is misleading, so a source is kept only when the answer shares a
    distinctive two-word phrase with it, OR a meaningful fraction (and absolute
    count) of the source's distinctive content words reappear in the answer.
    Returns the matching source dicts unchanged (internal underscore keys intact;
    the caller strips them before emit/save)."""
    if not answer or not sources:
        return []
    ans_tokens = _rag_content_tokens(answer)
    if not ans_tokens:
        return []
    ans_words = set(ans_tokens)
    ans_bigrams = _rag_bigrams(ans_tokens)
    from urllib.parse import unquote

    used = []
    for s in sources:
        # A figure whose image the answer actually embeds is used by definition —
        # its *text* (a VLM caption) rarely overlaps the answer's prose, so the
        # token check below would wrongly drop the chip for the very image shown.
        img = s.get("image_url")
        if img and (img in answer or unquote(img) in answer):
            used.append(s)
            continue
        # A retrieved figure is not a used/citable source merely because its
        # verbose caption shares generic words with the answer. It becomes used
        # when actually displayed. Figure selection can opt into caption overlap
        # explicitly for standalone-image handling.
        if img and not include_unembedded_figures:
            continue
        src_tokens = _rag_content_tokens(s.get("_text") or s.get("snippet") or "")
        if not src_tokens:
            continue
        src_words = set(src_tokens)
        shared_bigrams = ans_bigrams & _rag_bigrams(src_tokens)
        overlap = ans_words & src_words
        frac = len(overlap) / max(1, len(src_words))
        if shared_bigrams or (len(overlap) >= 4 and frac >= min_overlap_frac):
            used.append(s)
    return used


def _source_usage_score(answer: str, source: dict) -> tuple:
    """Rank how directly the final prose reflects one retrieved source."""
    answer_tokens = _rag_content_tokens(answer)
    source_tokens = _rag_content_tokens(source.get("_text") or source.get("snippet") or "")
    if not answer_tokens or not source_tokens:
        return (0, 0, 0.0, 0.0)
    answer_words = set(answer_tokens)
    source_words = set(source_tokens)
    overlap = answer_words & source_words
    shared_bigrams = _rag_bigrams(answer_tokens) & _rag_bigrams(source_tokens)
    fraction = len(overlap) / max(1, len(source_words))
    try:
        retrieval_score = float(source.get("similarity") or 0.0)
    except Exception:
        retrieval_score = 0.0
    return (len(shared_bigrams), len(overlap), fraction, retrieval_score)


_RAG_ASSET_IMG_RE = re.compile(r"!\[[^\]]*\]\((?P<url>/api/personal/rag-asset\?source=[^)\s]*)\)")


def _max_answer_figures() -> int:
    """Ceiling on distinct anchored figures one answer may show.

    Selection stays one-figure-per-used-text-anchor — a multi-topic question
    that demonstrably used two text pages gets both their figures — so this is
    a safety cap, not the selector. Precision comes from the anchor pairing."""
    try:
        return max(1, min(int(os.getenv("RAG_MAX_ANSWER_FIGURES", "3") or 3), 6))
    except Exception:
        return 3


def _min_extra_figure_bigrams() -> int:
    """Caption-overlap floor a SECOND (third, …) figure must clear before it may
    ride along. See ``_gate_figures_by_caption``."""
    try:
        return max(1, min(int(os.getenv("RAG_MIN_EXTRA_FIGURE_BIGRAMS", "2") or 2), 20))
    except Exception:
        return 2


def _gate_figures_by_caption(prose: str, figures: list) -> list:
    """Keep the figure the answer actually illustrates, plus any other that
    earns its place on its OWN caption.

    Anchor pairing alone over-admits. ``filter_used_rag_sources`` counts a text
    chunk as "used" on a *single* shared bigram, and inside one product manual
    the boilerplate (the product name in the page header) repeats on every page — so several
    chunks look used, each drags in its page's figure, and the answer ends with
    a pile of screenshots it never refers to. On a real "Band einfügen" answer,
    a page about *Freies Dataset* was authorized solely by the phrase "über
    Neu" appearing in a parenthetical.

    A figure's caption is the honest signal, now that captions are written in
    the document's own language (``RAG_CAPTION_LANGUAGE``). On that same answer
    the correct screenshot shared 12 caption bigrams with the prose and the two
    spurious ones shared 1 each — while their RETRIEVAL scores ranked them
    backwards (0.926 for the least relevant, 0.178 for the right one). That is
    why this gate reads prose overlap and never similarity.

    The best figure is always kept, so a thin caption can never cost the one
    image that matters; the bar applies only to the extras, and scales with the
    leader so it stays meaningful whatever the captions look like. A genuinely
    multi-topic answer keeps every figure whose page it actually discussed.
    """
    if len(figures) <= 1:
        return figures
    ranked = sorted(figures, key=lambda f: _source_usage_score(prose, f), reverse=True)
    lead = _source_usage_score(prose, ranked[0])[0]
    floor = _min_extra_figure_bigrams()
    if lead < floor:
        # Even the best figure's caption shares no distinctive phrasing with the
        # prose — short captions ("Band einfügen") simply do not repeat verbatim.
        # With no usable caption signal the gate has nothing to discriminate on,
        # so it must not fire: anchor pairing already authorized these figures.
        return ranked
    bar = max(floor, lead // 3)
    kept = [ranked[0]]
    for fig in ranked[1:]:
        shared = _source_usage_score(prose, fig)[0]
        if shared >= bar:
            kept.append(fig)
        else:
            logger.info(
                "figure gate: dropped %s (caption bigrams %d < %d)",
                (fig.get("image_url") or "")[:160],
                shared,
                bar,
            )
    return kept


def _eligible_figures_for_answer(answer: str, sources: list) -> list:
    """Pair figures with the exact text page/anchor used by the final answer.

    A filename is not sufficient provenance: every page and figure extracted
    from one PDF has the same filename. Internal ``_id``/``_anchor_id`` and
    ``_source``/``_page`` fields preserve the retrieval relationship without
    exposing it to clients. Legacy callers without those fields retain the old
    filename fallback.
    """
    figures = [s for s in (sources or []) if s.get("image_url")]
    if not answer or not figures:
        return []

    # Do not count a model-emitted image URL as proof that its figure was used;
    # determine usage from the prose/caption overlap and text anchors instead.
    prose = _RAG_ASSET_IMG_RE.sub("", answer)
    used = filter_used_rag_sources(prose, sources, include_unembedded_figures=True)
    used_text = [s for s in used if not s.get("image_url")]
    used_figures = [s for s in used if s.get("image_url")]

    precise = any(
        s.get("_anchor_id") or (s.get("_source") and s.get("_page") is not None) for s in figures
    ) and any(s.get("_id") or (s.get("_source") and s.get("_page") is not None) for s in used_text)

    # Walk the used text chunks from most to least reflected in the final
    # answer and collect ONE figure per distinct text anchor. A multi-topic
    # answer that demonstrably used two pages may show both their figures;
    # precision is unchanged because the figure relationship itself is never
    # inferred from words — it must carry that exact text hit's anchor id.
    used_text.sort(key=lambda s: _source_usage_score(prose, s), reverse=True)
    cap = _max_answer_figures()
    selected: list = []
    seen_urls: set = set()

    def _take(fig: dict) -> None:
        url = fig.get("image_url")
        if url and url not in seen_urls:
            seen_urls.add(url)
            selected.append(fig)

    for text_source in used_text:
        if len(selected) >= cap:
            break
        text_id = text_source.get("_id")
        page_key = (text_source.get("_source"), text_source.get("_page"))
        anchored = [fig for fig in figures if text_id and fig.get("_anchor_id") == text_id]
        if anchored:
            # Multiple crops may legitimately belong to one page/text anchor.
            # Caption overlap may order those siblings, but it can never create
            # or cross the anchor relationship.
            anchored.sort(key=lambda s: _source_usage_score(prose, s), reverse=True)
            _take(anchored[0])
            continue

        # Backward compatibility for records created before anchor ids were
        # carried into chat sources. Only unanchored figures may use page
        # provenance; an image anchored elsewhere can never jump pages/chunks.
        legacy_page_figures = [
            fig
            for fig in figures
            if not fig.get("_anchor_id")
            and page_key[0]
            and page_key[1] is not None
            and (fig.get("_source"), fig.get("_page")) == page_key
        ]
        if legacy_page_figures:
            _take(legacy_page_figures[0])

    if selected:
        # One-per-used-anchor is the *candidate* set, not the answer: several
        # chunks of the same manual look "used" on one shared bigram each. Let
        # the captions decide which of those figures the prose really shows.
        return _gate_figures_by_caption(prose, selected)

    # Standalone images have no owning text anchor and may be used directly.
    # Anchored document figures are deliberately excluded from this path.
    if not used_text:
        standalone = [fig for fig in used_figures if not fig.get("_anchor_id")]
        standalone.sort(key=lambda s: _source_usage_score(prose, s), reverse=True)
        if standalone:
            return standalone[:1]

    if precise:
        return []

    # Backward-compatible fallback for older/unit-test source dictionaries.
    used_files = {s.get("filename") for s in used_text}
    legacy = [s for s in figures if s.get("filename") in used_files] or (
        figures if used_files else []
    )
    legacy.sort(key=lambda s: _source_usage_score(prose, s), reverse=True)
    return legacy[:1]


def strip_unauthorized_figures(answer: str, sources: list) -> str:
    """Remove inline document figures that are fabricated or irrelevant.

    The model is told to copy figure ``image_url`` values verbatim from the
    retrieved context. A retrieved URL alone is not sufficient for an anchored
    document figure: the final prose must also use that figure's exact text
    anchor, as determined by ``_eligible_figures_for_answer``. This closes the
    path where broad retrieval (for example "database" or "report") exposes an
    unrelated screenshot and the model embeds it on its own.

    Unanchored figures without page provenance are standalone images or legacy
    source records; for those, retrieval membership remains the only available
    authorization signal. Non-RAG images (generated images and external URLs)
    are left untouched."""
    if not answer or "/api/personal/rag-asset" not in answer:
        return answer
    from urllib.parse import unquote

    # Compare percent-decoded: models routinely "clean up" copied URLs (%2F → /),
    # which must not get an authorized figure stripped. Decoding can't authorize
    # a fabricated path — it only normalizes encodings of the same path.
    def _norm(u: str) -> str:
        return unquote(unquote(u or ""))

    retrieved = {_norm(s.get("image_url")): s for s in (sources or []) if s.get("image_url")}
    eligible = {
        _norm(s.get("image_url"))
        for s in _eligible_figures_for_answer(answer, sources)
        if s.get("image_url")
    }

    def _keep(m: "re.Match") -> str:
        url = _norm(m.group("url"))
        source = retrieved.get(url)
        if source is None:
            logger.info("figure guard: stripped fabricated image %s", m.group("url")[:200])
            return ""
        # Exact anchors are present on current companion figures. Page
        # provenance covers older indexed document figures that predate anchor
        # ids. A source with neither is a standalone/legacy image, for which
        # there is no text anchor to validate.
        requires_relevance = (
            bool(source.get("_anchor_id"))
            or source.get("_page") is not None
            or source.get("_synthetic_anchor") is True
        )
        if not requires_relevance or url in eligible:
            return m.group(0)
        logger.info(
            "figure guard: stripped retrieved but irrelevant image %s",
            m.group("url")[:200],
        )
        return ""

    return _RAG_ASSET_IMG_RE.sub(_keep, answer)


def append_missing_figures(answer: str, sources: list, *, max_figures: Optional[int] = None) -> str:
    """Deterministic backstop for inline figures: when the answer drew on a
    retrieved document that has a figure but embeds no rag-asset image itself,
    return ready-made figure Markdown for the caller to append to the answer.

    The model is instructed (_FIGURE_EMBED_RULE) to copy the figure line into
    its answer, but small local models skip that often enough that figures
    appeared randomly. Rather than trust sampling, the server guarantees it.
    Returns '' when the answer already shows a rag-asset image, no figure was
    retrieved, or the answer didn't demonstrably use any retrieved source."""
    if not answer or not sources:
        return ""
    if _RAG_ASSET_IMG_RE.search(answer):
        return ""  # the model embedded one itself
    matched = _eligible_figures_for_answer(answer, sources)
    limit = max_figures if max_figures is not None else _max_answer_figures()
    lines = []
    for s in matched[:limit]:
        cap = (s.get("image_caption") or s.get("filename") or "figure").strip()
        # First line only, brackets sanitized, capped — mirrors the alt-text
        # treatment in the injected figure section (chat_processor._rag_section).
        cap = cap.splitlines()[0].replace("[", "(").replace("]", ")")[:120].strip() or "figure"
        lines.append(f"![{cap}]({s['image_url']})")
    return "\n\n" + "\n\n".join(lines) if lines else ""


_CITE_MARKER_RE = re.compile(r"\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]")
_LIST_ITEM_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")


def attribute_rag_citations(answer: str, sources: list) -> list:
    """Inline "[n]" markers for knowledge sources the model used but did not cite.

    The model is told to cite by number, but small local models often answer
    from the retrieved sections without a single marker, leaving only the
    source row under the answer. As a backstop, each prose line (paragraph or
    list item) is matched against the numbered text sources by the same
    overlap score that decides "used" (``_source_usage_score``) and gets the
    best match appended. Runs only when the answer cites no knowledge source
    at all, so a model that does cite is never second-guessed.

    Returns ``[(old_line, new_line), ...]`` patches rather than a rewritten
    string: the caller applies them to the saved text, to ``round_texts`` and
    (as an event) to the already-streamed bubble alike.
    """
    numbered = [s for s in (sources or []) if s.get("n") and not s.get("image_url")]
    if not answer or not numbered:
        return []
    cited = {
        int(x) for m in _CITE_MARKER_RE.finditer(answer) for x in re.split(r"\s*,\s*", m.group(1))
    }
    if cited & {s["n"] for s in numbered}:
        return []

    patches = []
    in_fence = False
    prev_n = None
    for line in answer.split("\n"):
        stripped = line.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            prev_n = None
            continue
        if not stripped:
            prev_n = None
            continue
        prose = _LIST_ITEM_RE.sub("", stripped)
        if (
            in_fence
            or stripped.startswith(("#", "|", "!", ">", "$$"))
            or len(prose) < 40
            or prose.endswith(":")
        ):
            continue
        best, best_score = None, None
        for s in numbered:
            score = _source_usage_score(prose, s)
            if best_score is None or score > best_score:
                best, best_score = s, score
        bigrams, overlap = best_score[0], best_score[1]
        if not (bigrams >= 2 or overlap >= 5):
            continue
        n = best["n"]
        # A paragraph continued over several lines needs one pill, not one per
        # line; list items are separate claims and each gets its own.
        if n == prev_n and not _LIST_ITEM_RE.match(line):
            continue
        patches.append((line, f"{line.rstrip()} [{n}]"))
        prev_n = n
    return patches


def apply_line_patches(text: str, patches: list) -> str:
    """Apply (old_line, new_line) patches; the last occurrence wins, because
    the final round's text sits at the end of a multi-round response."""
    for old, new in patches:
        at = text.rfind(old)
        if at >= 0:
            text = text[:at] + new + text[at + len(old) :]
    return text


def public_rag_sources(sources: list) -> list:
    """Strip internal (underscore-prefixed) keys so a source is safe to emit to
    the client / persist to the DB."""
    return [
        {k: v for k, v in (s or {}).items() if not str(k).startswith("_")} for s in (sources or [])
    ]


def accumulate_token_usage(session_id: str, metrics: dict):
    """Add input/output token counts to the session's running totals."""
    in_t = metrics.get("input_tokens", 0)
    out_t = metrics.get("output_tokens", 0)
    if not (in_t or out_t):
        return
    db = SessionLocal()
    try:
        db_s = db.query(DBSession).filter(DBSession.id == session_id).first()
        if db_s:
            db_s.total_input_tokens = (db_s.total_input_tokens or 0) + in_t
            db_s.total_output_tokens = (db_s.total_output_tokens or 0) + out_t
            db.commit()
    except Exception:
        db.rollback()
    finally:
        db.close()


def _normalize_thinking(text: str) -> str:
    """Wrap inline thinking patterns in <think> tags so they persist on reload.

    Handles:
    - "Thinking Process:" (Qwen3.5)
    - Gemma-style inline reasoning ("The user said/asked...", "I should/need to...")
    - Garbled <think> tags (reasoning before the tag, unclosed tags)
    """
    import re

    if not text:
        return text
    from src.text_helpers import normalize_thinking_markup

    text = normalize_thinking_markup(text)
    reasoning_prefix_re = re.compile(
        r"^\s*(?:thinking(?:\s+process)?\s*:|the user |i need |i should |i will |they are |the question |i can )",
        re.IGNORECASE,
    )
    thinking_prefix_re = re.compile(r"^thinking(?:\s+process)?\s*:\s*", re.IGNORECASE)

    # Handle garbled <think> tags: reasoning text followed by <think> as separator
    # e.g. "The user said...I should respond.\n<think>Hey! What's up?"
    garbled = re.match(
        r"^([\s\S]+?)\n*<think(?:ing)?>\s*([\s\S]*?)(?:</think(?:ing)?>)?\s*$", text, re.IGNORECASE
    )
    if garbled:
        before = garbled.group(1).strip()
        after = garbled.group(2).strip()
        # Only treat as garbled if the part before <think> looks like reasoning
        reasoning_starts = (
            "The user ",
            "I need ",
            "I should ",
            "I will ",
            "They are ",
            "The question ",
            "I can ",
            "Thinking Process",
            "Thinking:",
        )
        stripped_before = before.lstrip()
        if any(
            stripped_before.startswith(p) for p in reasoning_starts
        ) or reasoning_prefix_re.match(stripped_before):
            # Strip "Thinking:" prefix from the thinking content
            stripped_before = thinking_prefix_re.sub("", stripped_before)
            return "<think>" + stripped_before + "</think>\n" + after

    if "<think" in text.lower():
        return text  # already has proper think tags

    # Qwen3.5: "Thinking Process:" or "Thinking:" prefix
    if thinking_prefix_re.match(text.lstrip()):
        # Try clean boundary first
        m = re.match(
            r"^(Thinking(?:\s+Process)?:[\s\S]*?)(\n\n(?=[A-Z]|Hey|Yo|Hi|Sure|I |What|Here|Let|The |This |OK|Ok|Yes|No |So |Well |Thank|Alright|Of course|Absolutely|Great|Hello|As ))",
            text,
            re.IGNORECASE | re.MULTILINE,
        )
        if m:
            think = thinking_prefix_re.sub("", m.group(1)).strip()
            return "<think>" + think + "</think>" + text[m.end() - 2 :]
        # Fallback: find last non-indented paragraph as reply
        parts = text.split("\n\n")
        for i in range(len(parts) - 1, 0, -1):
            line = parts[i].strip()
            if line and not re.match(r"^[\d*\-\s(]", line) and len(line) > 5:
                think = thinking_prefix_re.sub("", "\n\n".join(parts[:i])).strip()
                reply = "\n\n".join(parts[i:])
                return "<think>" + think + "</think>\n\n" + reply
        # Last resort: look for a quoted final response inside the thinking
        # Qwen often drafts the reply as "Option: ..." or * "reply text"
        last_quote = re.findall(r'["\u201c]([^"\u201d]{10,})["\u201d]', text)
        if last_quote:
            reply = last_quote[-1].strip()
            think = thinking_prefix_re.sub("", text).strip()
            return "<think>" + think + "</think>\n\n" + reply
        # Truly no reply found
        think = thinking_prefix_re.sub("", text).strip()
        return "<think>" + think + "</think>"

    # Gemma-style: starts with reasoning ("The user", "I need", "I should", etc.)
    stripped_text = text.lstrip()
    first_line = stripped_text.split("\n")[0].strip()
    reasoning_starts = (
        "The user ",
        "I need ",
        "I should ",
        "I will ",
        "They are ",
        "The question ",
        "I can ",
    )
    reply_starts = (
        "Hey",
        "Hi ",
        "Hi!",
        "Hello",
        "Sure",
        "Yes",
        "No ",
        "No,",
        "Yo",
        "OK",
        "Here",
        "Absolutely",
        "Of course",
        "Great",
        "Alright",
        "Thanks",
        "Welcome",
        "Good ",
        "I'm happy",
        "I'd be",
    )
    if any(first_line.startswith(p) for p in reasoning_starts):
        # Try line-by-line split first
        lines = stripped_text.split("\n")
        for i, line in enumerate(lines):
            stripped = line.strip()
            if not stripped:
                continue
            if i > 0 and any(stripped.startswith(p) for p in reply_starts):
                think = "\n".join(lines[:i])
                reply = "\n".join(lines[i:])
                return "<think>" + think + "</think>\n" + reply

        # Try within-line split — model mashed thinking + reply on one line
        # Look for reply pattern after a period or sentence end
        for p in reply_starts:
            # Match: "...reasoning text.Reply text" or "...reasoning text. Reply text"
            pattern = r"([.!?])\s*(" + re.escape(p) + r")"
            m = re.search(pattern, stripped_text)
            if m and m.start() > 20:  # at least 20 chars of reasoning before
                think = stripped_text[: m.start() + 1]  # include the period
                reply = stripped_text[m.start() + 1 :].lstrip()
                return "<think>" + think + "</think>\n" + reply

        # Last resort: find last non-reasoning line
        for i in range(len(lines) - 1, 0, -1):
            stripped = lines[i].strip()
            if (
                stripped
                and not any(stripped.startswith(p) for p in reasoning_starts)
                and not stripped.startswith("*")
                and len(stripped) > 3
            ):
                think = "\n".join(lines[:i])
                reply = "\n".join(lines[i:])
                return "<think>" + think + "</think>\n" + reply

    return text


def _extract_thinking_meta(text: str) -> dict | None:
    """Extract thinking content into metadata, return {thinking, reply, time} or None."""
    import re

    if not text:
        return None
    from src.text_helpers import normalize_thinking_markup

    original_text = text
    text = normalize_thinking_markup(text)
    normalized_changed = text != original_text

    # Check for <think> tags (native or injected)
    time_match = re.search(r'<think(?:ing)?\s+time="([\d.]+)"', text)
    think_time = time_match.group(1) if time_match else None
    # Strip time attr for parsing
    clean = re.sub(r'<think(?:ing)?\s+time="[\d.]+"', "<think", text)

    think_match = re.match(
        r"^[\s]*<think(?:ing)?>([\s\S]*?)</think(?:ing)?>\s*([\s\S]*)", clean, re.IGNORECASE
    )
    if think_match:
        thinking = think_match.group(1).strip()
        reply = think_match.group(2).strip()
        # Only strip the thinking out into metadata when there's an actual reply
        # left over. If reply is empty (model hit max_tokens inside <think>, or
        # the turn was reasoning-only), keep the raw text as content — otherwise
        # the saved message has empty content and the bubble looks blank on
        # reload. The renderer's processWithThinking still extracts the <think>
        # block visually at display time, so nothing changes for the normal case.
        if thinking and reply:
            return {"thinking": thinking, "reply": reply, "time": think_time}

    # Detect Thinking Process: or Gemma-style reasoning
    normalized = _normalize_thinking(text)
    if "<think>" in normalized:
        think_match2 = re.match(
            r"^[\s]*<think(?:ing)?>([\s\S]*?)</think(?:ing)?>\s*([\s\S]*)",
            normalized,
            re.IGNORECASE,
        )
        if think_match2:
            thinking = think_match2.group(1).strip()
            reply = think_match2.group(2).strip()
            if thinking and reply:
                return {"thinking": thinking, "reply": reply, "time": think_time}

    if normalized_changed and text.strip() and text.strip() != original_text.strip():
        return {"thinking": "", "reply": text.strip(), "time": think_time}

    return None


def clean_thinking_for_save(content: str, metadata: dict | None = None) -> tuple[str, dict]:
    """Extract thinking from content into metadata. Use for save paths that bypass save_assistant_response."""
    md = dict(metadata) if metadata else {}
    info = _extract_thinking_meta(content)
    if info:
        if info.get("thinking"):
            md["thinking"] = info["thinking"]
        if info.get("time"):
            md["thinking_time"] = info["time"]
        return info["reply"], md
    return content, md


def save_assistant_response(
    sess,
    session_manager,
    session_id: str,
    full_response: str,
    last_metrics: dict | None,
    *,
    character_name: str = None,
    rag_sources: list = None,
    citations: list = None,
    research_sources: list = None,
    do_research: bool = False,
    tool_events: list = None,
    incognito: bool = False,
):
    """Add assistant response to session history. In incognito mode, keeps in-memory context but skips DB persistence."""
    md = dict(last_metrics) if last_metrics else {}
    md["model"] = sess.model
    if character_name:
        md["character_name"] = character_name
    if rag_sources:
        md["rag_sources"] = rag_sources
    if citations:
        md["citations"] = citations
    if research_sources:
        md["research_sources"] = research_sources
    if do_research and not research_sources:
        md["research_clarification"] = True
    if tool_events:
        md["tool_events"] = tool_events

    # Extract thinking into metadata (don't pollute message content with <think> tags)
    _think_info = _extract_thinking_meta(full_response)
    if _think_info:
        if _think_info.get("thinking"):
            md["thinking"] = _think_info["thinking"]
        if _think_info.get("time"):
            md["thinking_time"] = _think_info.get("time")
        _content = _think_info["reply"]
    else:
        _content = full_response
    if isinstance(md.get(WIRE_KEY), dict):
        stamp_answer(md[WIRE_KEY], _content)
    sess.add_message(ChatMessage("assistant", _content, metadata=md))

    if not incognito:
        from core.database import update_session_last_accessed

        update_session_last_accessed(session_id)
        session_manager.save_sessions()

    # Return the persisted message's DB id so the stream can wire it onto the
    # freshly-rendered bubble — lets the user edit/delete a just-streamed reply
    # without reloading. Incognito returns None: those messages are ephemeral,
    # so we don't hand out an edit/delete handle for them.
    if incognito:
        return None
    try:
        _last = sess.history[-1]
        _meta = getattr(_last, "metadata", None)
        if isinstance(_meta, dict):
            return _meta.get("_db_id")
    except (IndexError, AttributeError):
        pass
    return None


def run_post_response_tasks(session_id: str, last_metrics: dict | None):
    """Fire background tasks after a completed response: token accounting.

    Automatic skill extraction used to run here. It was removed: it fired on
    `rounds >= 2 or tool_calls >= 2` — met by any turn with a single tool call —
    and judged reusability from the transcript's shape alone, with no notion of
    where the answer came from. A how-to read out of a retrieved document is
    literally a numbered computer procedure, so knowledge-base content was
    laundered into pseudo-skills that then sat in the always-injected skills
    index, never refreshed when the source document changed. Skills are now
    created deliberately: `create_skill` / `manage_skills` and the uploaded
    SKILL.md library, both unaffected. Every parameter that existed only to
    feed the extractor went with it — what remains is the session and its
    metrics.
    """
    # Token accumulation
    if last_metrics:
        accumulate_token_usage(session_id, last_metrics)

    # Auto-name now fires immediately when the message is sent (see the chat
    # routes, right after build_chat_context) rather than waiting for the full
    # response — that made titles inconsistent when a stream was interrupted
    # before reaching this point.
