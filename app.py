# app.py — slim orchestrator
import mimetypes
import os


def register_static_mime_types() -> None:
    """Force stable JS module MIME types across platforms.

    Some native Windows setups inherit stale/incorrect registry mappings for
    ``.js``/``.mjs``, which can make Starlette serve ES modules with a non-JS
    ``Content-Type`` and cause the UI to load but fail on click. Re-register the
    standard MIME types at startup so static assets are served consistently.
    """

    mimetypes.add_type("text/javascript", ".js")
    mimetypes.add_type("application/javascript", ".mjs")


register_static_mime_types()

# Windows: force HuggingFace/fastembed to COPY model files instead of symlinking.
# On a network-share/UNC data dir Windows can't follow HF's symlinks ([WinError
# 1463]), so the ONNX embedding model fails to load. huggingface_hub reads this
# at import time, so set it before anything pulls it in. (Mirrored in
# src/embeddings.py for non-server entrypoints.)
if os.name == "nt":
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS", "1")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

from dotenv import load_dotenv

# encoding="utf-8-sig" tolerates a UTF-8 BOM in .env — a common Windows gotcha
# when the file is saved from Notepad. Without this, the first key parses as
# "﻿AUTH_ENABLED" instead of "AUTH_ENABLED", so AUTH_ENABLED=false (etc.)
# is silently ignored and the user is unexpectedly forced to log in (issue #142).
# utf-8-sig reads plain UTF-8 (no BOM) identically, so this is safe everywhere.
load_dotenv(encoding="utf-8-sig")

import asyncio
import html
import json
import logging
import re
import secrets
from contextlib import asynccontextmanager
from datetime import datetime
from functools import lru_cache
from typing import Dict

import bcrypt as _bcrypt
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import RedirectResponse

from core.auth import AuthManager

# Core imports
from core.compression import CompressionMiddleware, PrecompressedStatic
from core.constants import (
    BASE_DIR,
    OPENAI_API_KEY,
    REQUEST_TIMEOUT,
    SESSIONS_FILE,
    STATIC_DIR,
)
from core.database import ApiToken, SessionLocal
from core.exceptions import (
    InvalidFileUploadError,
    LLMServiceError,
    SessionNotFoundError,
)
from core.middleware import SecurityHeadersMiddleware
from src.generated_images import GENERATED_IMAGE_HEADERS, resolve_generated_image_path

# ========= LOGGING =========
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

# ========= APP =========
# Lifespan is defined below (after all helpers it references are in scope)
# and passed to FastAPI so we can use the modern context-manager lifecycle
# instead of the deprecated @app.on_event("startup"/"shutdown") decorators.
app = FastAPI(
    title="Talos",
    description="Self-hosted multi-user AI workspace with isolated per-user sandboxes",
    version="1.0.0",
    # `/docs` serves the MkDocs documentation site (mounted below), so FastAPI's
    # built-in interactive API reference is relocated to `/api/docs` / `/api/redoc`.
    # The raw schema stays at the conventional `/openapi.json`.
    docs_url="/api/docs",
    redoc_url="/api/redoc",
)

# ========= COMPRESSION =========
# Added first, so it sits innermost and sees each answer in one piece, before
# the middlewares below re-stream it.
app.add_middleware(CompressionMiddleware)

# ========= CORS =========
allowed_origins = os.getenv("ALLOWED_ORIGINS", "http://localhost,http://127.0.0.1").split(",")
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=[
        "Accept",
        "Authorization",
        "Content-Type",
        "X-API-Key",
        "X-Auth-Token",
        "X-Talos-Internal-Token",
        "X-Talos-Owner",
        "X-Requested-With",
        "X-TZ-Offset",
    ],
)

# ========= SECURITY HEADERS MIDDLEWARE =========
app.add_middleware(SecurityHeadersMiddleware)


# ========= REQUEST TIMEOUT (FALLBACK FOR HUNG HANDLERS) =========
# If a single request takes longer than REQUEST_HARD_TIMEOUT, abort it and
# return 504 instead of holding the event loop hostage. Whitelisted paths
# (streaming and long-running uploads) are exempt because they
# legitimately stay open. Without this, a single hung subprocess.run or
# missing-timeout httpx call locks up the entire server for everyone.
import asyncio as _asyncio

from starlette.middleware.base import BaseHTTPMiddleware as _BaseHTTPMiddleware
from starlette.responses import JSONResponse as _JSONResponse

REQUEST_HARD_TIMEOUT = float(os.getenv("REQUEST_HARD_TIMEOUT", "45"))
_TIMEOUT_EXEMPT_PREFIXES = (
    "/api/chat",  # streaming
    "/api/model/download",  # tmux setup may run pip installs
    "/api/model/probe",  # SSE; iterates models with up to 8s timeout each
    "/api/model-endpoints",  # /probe sub-route also iterates models
    "/api/upload",  # large files
    "/api/admin/device/files",  # streaming SFTP uploads
    "/api/personal/upload",  # RAG knowledge-base uploads (multi-GB videos for ASR)
)


class _RequestTimeoutMiddleware(_BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        path = request.url.path or ""
        if any(path.startswith(p) for p in _TIMEOUT_EXEMPT_PREFIXES):
            return await call_next(request)
        try:
            return await _asyncio.wait_for(call_next(request), timeout=REQUEST_HARD_TIMEOUT)
        except _asyncio.TimeoutError:
            return _JSONResponse(
                {"detail": f"Request exceeded {REQUEST_HARD_TIMEOUT:.0f}s timeout"},
                status_code=504,
            )


app.add_middleware(_RequestTimeoutMiddleware)


class _SandboxPeerMiddleware(_BaseHTTPMiddleware):
    """Refuse every request from the code sandbox.

    The app sits on the sandbox's internal network to reach its daemon, and code
    in a workspace can use that route back. Its address is private, so without
    this it would pass as the local network for token-free MCP: knowledge,
    SQL, and web_fetch as a way out of a sandbox that has no internet. Nothing
    in the sandbox needs the app, so the whole app is closed to it.
    """

    async def dispatch(self, request, call_next):
        from core.net_trust import is_sandbox_peer

        if await is_sandbox_peer(request.client.host if request.client else None):
            return _JSONResponse({"detail": "Not available from the sandbox"}, status_code=403)
        return await call_next(request)


app.add_middleware(_SandboxPeerMiddleware)

# ========= AUTH =========
from routes.auth_routes import SESSION_COOKIE, setup_auth_routes

auth_manager = AuthManager()
app.state.auth_manager = auth_manager
AUTH_ENABLED = os.getenv("AUTH_ENABLED", "true").lower() != "false"
LOCALHOST_BYPASS = os.getenv("LOCALHOST_BYPASS", "false").lower() == "true"
if LOCALHOST_BYPASS:
    logger.warning(
        "LOCALHOST_BYPASS is enabled, loopback requests bypass authentication. Do not expose this instance to a network."
    )

from core.net_trust import (
    PROXY_FORWARD_HEADERS as _PROXY_FWD_HEADERS,
)
from core.net_trust import (
    client_in_networks,
    mcp_open_networks,
)

# --- Token-free MCP from the local network ----------------------------------
# `POST /mcp` answers without an API token for callers on the local network, so
# an agent framework on the same LAN needs no long-lived bearer token in
# its config and no setup step. Exactly one read-only endpoint is exempted;
# everything else on the instance stays behind auth, and a caller that *does*
# send a token keeps its own scopes and owner.
#
# On by default because the exemption is bounded by client address, not by
# trust in the caller: MCP_OPEN_NETWORKS defaults to loopback plus the RFC1918
# ranges, so a request from the public internet is refused here and falls
# through to normal token auth. An instance that is only reachable on the LAN
# was already readable by everyone on that LAN through the browser UI's login;
# what changes is that a machine there can read it without one.
#
# Set MCP_OPEN=false to require a token again, or narrow MCP_OPEN_NETWORKS to
# the one server that should have it (e.g. 192.168.1.42/32).
MCP_OPEN = os.getenv("MCP_OPEN", "true").lower() != "false"
_MCP_OPEN_NETWORKS = mcp_open_networks()
if MCP_OPEN:
    logger.info(
        "Token-free MCP is on: POST /mcp answers without a token for clients in %s "
        "(read-only: knowledge bases + skills, no web). Set MCP_OPEN=false to require a token.",
        ", ".join(str(n) for n in _MCP_OPEN_NETWORKS) or "(no valid network — effectively off)",
    )


def _mcp_open_allowed(request) -> bool:
    """Whether this request may use the token-free MCP endpoint."""
    if not MCP_OPEN:
        return False
    host = request.client.host if request.client else None
    return client_in_networks(host, request.headers, _MCP_OPEN_NETWORKS)


if AUTH_ENABLED:
    AUTH_EXEMPT_EXACT = {
        "/api/auth/setup",
        "/api/auth/signup",
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/status",
        "/api/auth/features",
        "/api/auth/settings",
        "/api/auth/integrations/presets",
        "/api/health",
        "/api/version",
        # Images inside interactive answers are requested by a sandboxed
        # (opaque-origin) frame, which carries no cookie. The route accepts
        # only URLs signed when the answer was rendered (routes/ui_routes.py).
        "/api/ui/img",
    }
    # /assets are the hashed Vite bundles of the React UI (web/dist); /static
    # now serves only fonts. All are code/assets (no data) and must be loadable
    # before a cookie exists so the login screen can render.
    # /api/ui/tiles/: map tiles requested by the sandboxed (cookie-less) frame of
    # an interactive answer; the route serves only the configured tile server.
    AUTH_EXEMPT_PREFIXES = ["/static", "/assets", "/fonts", "/branding/", "/api/ui/tiles/"]
    AUTH_EXEMPT_PATTERNS = []

    def _is_auth_exempt(path: str) -> bool:
        if path in AUTH_EXEMPT_EXACT:
            return True
        # The React shell at "/" gates itself: it renders its own login/setup
        # screens from /api/auth/status, so the HTML (code only, no data) must
        # be loadable without a cookie. All /api/* routes stay protected.
        if path == "/":
            return True
        if any(path.startswith(p) for p in AUTH_EXEMPT_PREFIXES):
            return True
        return any(p.match(path) for p in AUTH_EXEMPT_PATTERNS)

    # In-memory token cache: prefix → list[(token_id, token_hash, owner, scopes)]. The DB
    # query was running on every API-bearer request and scanning bcrypt
    # checks linearly. With this cache, we hit the DB only when the cache
    # version bumps (token created/revoked) — see _token_cache_invalidate
    # in app.state, called by routes/api_token_routes.
    _token_cache: dict = {}
    _token_cache_lock = _asyncio.Lock()
    _token_cache_dirty = True

    def _token_cache_invalidate():
        nonlocal_dict = app.state.__dict__
        nonlocal_dict["_token_cache_dirty"] = True

    app.state.invalidate_token_cache = _token_cache_invalidate
    app.state._token_cache = _token_cache
    app.state._token_cache_dirty = True

    def _refresh_token_cache():
        """Rebuild the prefix→[(id,hash)] map from the DB."""
        from collections import defaultdict

        new_map = defaultdict(list)
        db = SessionLocal()
        try:
            rows = db.query(ApiToken).filter(ApiToken.is_active == True).all()
            for r in rows:
                scopes = [
                    s.strip() for s in (getattr(r, "scopes", "") or "chat").split(",") if s.strip()
                ]
                new_map[r.token_prefix].append(
                    (r.id, r.token_hash, getattr(r, "owner", None), scopes)
                )
        finally:
            db.close()
        _token_cache.clear()
        _token_cache.update(new_map)
        app.state._token_cache_dirty = False

    def _is_trusted_loopback(request: Request) -> bool:
        """True ONLY for a DIRECT loopback connection with no proxy/tunnel
        forwarding headers. A bare ``client.host in ('127.0.0.1','::1')`` check is
        unsafe behind a Cloudflare tunnel / reverse proxy: those connect from
        loopback, so a remote visitor would otherwise inherit local trust and
        slip past LOCALHOST_BYPASS or spoof the internal-tool path. Talos's own
        in-process agent loopback calls carry none of these headers, so they still
        qualify."""
        host = request.client.host if request.client else None
        if host not in ("127.0.0.1", "::1"):
            return False
        for _h in _PROXY_FWD_HEADERS:
            if request.headers.get(_h):
                return False
        return True

    class AuthMiddleware(BaseHTTPMiddleware):
        async def dispatch(self, request: Request, call_next):
            path = request.url.path
            if _is_auth_exempt(path):
                return await call_next(request)
            # Token-free MCP on a trusted network (MCP_OPEN). Placed before the
            # bearer block so a caller that *does* send a token still gets its
            # own scopes and owner: this only removes the requirement, it does
            # not override an identity the caller provided.
            if path == "/mcp" and not request.headers.get("authorization"):
                if _mcp_open_allowed(request):
                    request.state.api_token = False
                    return await call_next(request)
            # In-process internal-tool token bypass. Used by the agent
            # tool layer when it HTTP-loopbacks to admin-gated routes
            # (no admin cookie available in that context). Restricted to
            # loopback clients + matching token to keep it locked down.
            try:
                from core.middleware import INTERNAL_TOOL_HEADER
                from core.middleware import INTERNAL_TOOL_TOKEN as _ITT

                _hdr = request.headers.get(INTERNAL_TOOL_HEADER)
                if _hdr and secrets.compare_digest(_hdr, _ITT) and _is_trusted_loopback(request):
                    # Impersonation: when the agent's loopback call sets
                    # X-Talos-Owner, attribute the request to that user only
                    # if they exist. Authorization checks remain separate; this
                    # is just owner attribution for notes/calendar/etc.
                    _impersonate = (request.headers.get("X-Talos-Owner") or "").strip()
                    _auth_mgr = getattr(request.app.state, "auth_manager", None) or auth_manager
                    if _impersonate and _impersonate in getattr(_auth_mgr, "users", {}):
                        request.state.current_user = _impersonate
                    else:
                        request.state.current_user = "internal-tool"
                    request.state.api_token = False
                    return await call_next(request)
            except Exception:
                pass
            # Allow DIRECT localhost requests (internal service calls from
            # heartbeats etc.). Tunnel/proxy-forwarded requests are excluded by
            # _is_trusted_loopback so LOCALHOST_BYPASS can't be abused over a
            # Cloudflare tunnel / reverse proxy. Keep LOCALHOST_BYPASS=false for
            # network-exposed deployments regardless.
            if LOCALHOST_BYPASS and _is_trusted_loopback(request):
                return await call_next(request)
            # OpenAI-compatible assistant endpoints (/v1/*) self-gate per
            # assistant (see routes/assistant_routes.py `require_auth`). The
            # middleware must NOT hard-reject them: an assistant with
            # require_auth=False is meant to be open on the LAN with no token.
            # We still let the Bearer block below run so a supplied token is
            # validated and stamped; only the *rejection* paths fall through.
            is_v1 = path.startswith("/v1/")

            if not auth_manager.is_configured:
                # No users yet — send browsers to the React shell, which renders
                # the first-time setup screen from /api/auth/status.
                if is_v1:
                    return await call_next(request)
                if not path.startswith("/api/"):
                    return RedirectResponse(url="/", status_code=302)
                return JSONResponse(status_code=401, content={"error": "Setup required"})

            # --- Bearer token auth (API tokens for external integrations) ---
            auth_header = request.headers.get("authorization", "")
            if auth_header.startswith("Bearer ody_"):
                raw_token = auth_header[7:]
                # Sanity check: tokens are "ody_" + 43 chars of base64
                if len(raw_token) < 12 or len(raw_token) > 100:
                    return JSONResponse(status_code=401, content={"error": "Invalid API token"})
                prefix = raw_token[:8]
                try:
                    if app.state._token_cache_dirty:
                        async with _token_cache_lock:
                            if app.state._token_cache_dirty:
                                await _asyncio.to_thread(_refresh_token_cache)
                    candidates = list(_token_cache.get(prefix, ()))
                    matched_id = None
                    matched_owner = None
                    matched_scopes = []
                    for tid, thash, owner, scopes in candidates:
                        if _bcrypt.checkpw(raw_token.encode(), thash.encode()):
                            matched_id = tid
                            matched_owner = owner
                            matched_scopes = scopes or []
                            break
                    if matched_id:
                        # Update last_used_at off the hot path. Doing it
                        # inline used to keep the request open across an
                        # extra commit; do it fire-and-forget instead.
                        async def _touch_last_used(tid: str):
                            def _do():
                                _db = SessionLocal()
                                try:
                                    _db.query(ApiToken).filter(ApiToken.id == tid).update(
                                        {"last_used_at": datetime.utcnow()}
                                    )
                                    _db.commit()
                                finally:
                                    _db.close()

                            try:
                                await _asyncio.to_thread(_do)
                            except Exception:
                                pass

                        _asyncio.create_task(_touch_last_used(matched_id))
                        # Keep bearer-token callers out of normal cookie/user
                        # routes. API-aware routes can read api_token_owner.
                        request.state.current_user = "api"
                        request.state.api_token = True
                        request.state.api_token_id = matched_id
                        request.state.api_token_owner = matched_owner
                        request.state.api_token_scopes = matched_scopes
                        return await call_next(request)
                except Exception:
                    logger.warning("API token auth error", exc_info=False)
                # Invalid bearer token. For /v1 let the route decide (an open
                # assistant still answers; a protected one returns 403); for
                # everything else reject immediately.
                if is_v1:
                    return await call_next(request)
                return JSONResponse(status_code=401, content={"error": "Invalid API token"})

            # --- Cookie-based session auth ---
            token = request.cookies.get(SESSION_COOKIE)
            if not auth_manager.validate_token(token):
                # /v1 falls through to per-assistant gating; an open assistant
                # answers without any cookie or token.
                if is_v1:
                    return await call_next(request)
                if path.startswith("/api/"):
                    return JSONResponse(status_code=401, content={"error": "Not authenticated"})
                return RedirectResponse(url="/", status_code=302)

            # Attach current username to request state for downstream routes
            request.state.current_user = auth_manager.get_username_for_token(token)
            request.state.api_token = False
            return await call_next(request)

    app.add_middleware(AuthMiddleware)
    logger.info("Auth middleware enabled (AUTH_ENABLED=true)")
else:
    logger.info("Auth middleware disabled (set AUTH_ENABLED=true to enable)")

# ========= STATIC FILES =========
os.makedirs(STATIC_DIR, exist_ok=True)


class _RevalidatingStatic(StaticFiles):
    """Serve static assets, forcing the browser to REVALIDATE source files
    (.js/.css/.html) on every load rather than serving a stale disk-cached copy.
    `no-cache` keeps the cached bytes but requires a conditional request;
    unchanged files still return a cheap 304 (ETag/Last-Modified preserved).
    `/static` now serves fonts (incl. user-uploaded custom fonts at
    /static/fonts/custom) — see routes/font_routes.py."""

    async def get_response(self, path, scope):
        resp = await super().get_response(path, scope)
        if path.endswith((".js", ".css", ".html")):
            resp.headers["Cache-Control"] = "no-cache"
        return resp


app.mount("/static", _RevalidatingStatic(directory="static"), name="static")

# ========= REACT UI (web/dist) =========
# The Vite/React app in web/ is the only frontend, served at "/". Vite emits
# content-hashed filenames under assets/, so those can be cached forever.
WEB_DIST = os.path.join(BASE_DIR, "web", "dist")
_WEB_INDEX = os.path.join(WEB_DIST, "index.html")


class _ImmutableStatic(PrecompressedStatic):
    async def get_response(self, path, scope):
        resp = await super().get_response(path, scope)
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp


if os.path.isdir(os.path.join(WEB_DIST, "assets")):
    app.mount(
        "/assets", _ImmutableStatic(directory=os.path.join(WEB_DIST, "assets")), name="webassets"
    )
    if os.path.isdir(os.path.join(WEB_DIST, "fonts")):
        app.mount(
            "/fonts", _ImmutableStatic(directory=os.path.join(WEB_DIST, "fonts")), name="webfonts"
        )
    logger.info("Web UI mounted (web/dist) — serving at /")
else:
    logger.warning('web/dist not found — run `npm run build` in web/ ("/" will 503 until built)')


# ========= DOCUMENTATION SITE (MkDocs → /docs) =========
# The static MkDocs build (see mkdocs.yml `site_dir`) is served at /docs. Built
# with `mkdocs build` locally or in the Docker docs stage. html=True so /docs and
# nested paths resolve to the right index.html. Mounted only when present so a
# dev checkout without a build still boots (the link 404s until `mkdocs build`).
DOCS_BUILD = os.path.join(BASE_DIR, "docs_build")
if os.path.isfile(os.path.join(DOCS_BUILD, "index.html")):
    app.mount("/docs", _RevalidatingStatic(directory=DOCS_BUILD, html=True), name="docs")
    logger.info("Docs site mounted (docs_build) — serving at /docs")
else:
    logger.info("docs_build not found — run `mkdocs build` to serve docs at /docs")


# ========= GENERATED IMAGES =========
@app.get("/api/generated-image/{filename}")
async def serve_generated_image(filename: str, request: Request):
    """Serve generated images from the data directory."""
    img_path = resolve_generated_image_path(filename)
    # SECURITY: filename is the only key, so anyone who knows / guesses a
    # 12-hex content hash could pull another user's image bytes. Require
    # auth and verify ownership via the gallery row (when one exists).
    try:
        from core.database import GalleryImage as _GI
        from core.database import SessionLocal as _SL
        from src.auth_helpers import get_current_user

        _user = get_current_user(request)
        if _user:
            _db = _SL()
            try:
                _row = _db.query(_GI).filter(_GI.filename == filename).first()
                # Generated-but-not-yet-imported images have no row → allow.
                # Row exists with a different owner → 404 (don't confirm existence).
                # A chat in a project is open to everyone in it, images included.
                if _row is not None and _row.owner and _row.owner != _user:
                    from src.projects import is_member, project_of_session

                    if not is_member(project_of_session(_row.session_id), _user):
                        raise HTTPException(status_code=404, detail="Image not found")
                # Deleted from the Artifacts page → gone everywhere.
                if _row is not None and _row.is_active is False:
                    raise HTTPException(status_code=404, detail="Image not found")
            finally:
                _db.close()
    except HTTPException:
        raise
    except Exception:
        pass
    ext = filename.rsplit(".", 1)[-1].lower()
    mime = {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "gif": "image/gif",
        "mp4": "video/mp4",
        "mov": "video/quicktime",
        "webm": "video/webm",
        "mkv": "video/x-matroska",
        "m4v": "video/mp4",
    }.get(ext, "application/octet-stream")
    # Generated-image filenames are content hashes → the bytes for a given
    # filename never change. Cache them hard so the gallery doesn't
    # re-download every full-size image each time it's opened. `immutable`
    # tells the browser it never needs to revalidate within the max-age.
    return FileResponse(
        str(img_path),
        media_type=mime,
        headers=GENERATED_IMAGE_HEADERS,
    )


# ========= RAG (vector document RAG) =========
# VectorRAG (Qdrant-backed hybrid personal-document search — see
# src/rag_vector.py). Initialized lazily via get_rag_manager() — returns None
# if the RAG backend isn't reachable (e.g. QDRANT_URL unset or Qdrant down), in
# which case personal-doc routes return a clean 503 instead of busy-retrying
# every request.
from src.rag_singleton import get_rag_manager

rag_manager = get_rag_manager()
rag_available = rag_manager is not None
if rag_available:
    logger.info("Vector document RAG initialized")
else:
    logger.info(
        "Vector document RAG not available at startup "
        "(ChromaDB may not be reachable yet — routes will retry lazily)"
    )

# ========= IMPORT CONFIG =========

# ========= COMPONENT INITIALIZATION =========
from src.app_initializer import initialize_managers

components = initialize_managers(BASE_DIR, rag_manager)

session_manager = components["session_manager"]
from src.assistant_log import set_session_manager as _set_asst_sm

_set_asst_sm(session_manager)
upload_handler = components["upload_handler"]
personal_docs_mgr = components["personal_docs_manager"]
api_key_manager = components["api_key_manager"]
preset_manager = components["preset_manager"]
chat_processor = components["chat_processor"]
chat_handler = components["chat_handler"]
model_discovery = components["model_discovery"]
skills_manager = components["skills_manager"]


# ========= EXCEPTION HANDLERS =========
@app.exception_handler(SessionNotFoundError)
async def session_not_found_handler(request: Request, exc: SessionNotFoundError):
    return JSONResponse(
        status_code=404, content={"error": "SESSION_NOT_FOUND", "message": str(exc)}
    )


@app.exception_handler(InvalidFileUploadError)
async def invalid_file_upload_handler(request: Request, exc: InvalidFileUploadError):
    return JSONResponse(
        status_code=400, content={"error": "INVALID_FILE_UPLOAD", "message": str(exc)}
    )


@app.exception_handler(LLMServiceError)
async def llm_service_error_handler(request: Request, exc: LLMServiceError):
    return JSONResponse(
        status_code=502, content={"error": "LLM_SERVICE_ERROR", "message": str(exc)}
    )


# ========= INCLUDE ROUTERS =========

# Auth
auth_router = setup_auth_routes(auth_manager)
app.include_router(auth_router)

# Uploads
from routes.upload_routes import setup_upload_routes

upload_router, upload_cleanup_func = setup_upload_routes(upload_handler)
app.include_router(upload_router)
upload_cleanup_task = None

# Emoji SVG proxy (same-origin, lazy-cached Twemoji) — lets the chat render
# emojis as flat SVG instead of system color glyphs.
from routes.emoji_routes import setup_emoji_routes

app.include_router(setup_emoji_routes())

from routes.workspace_routes import setup_workspace_routes

app.include_router(setup_workspace_routes())

# Sessions
from routes.session_routes import setup_session_routes

session_config = {
    "REQUEST_TIMEOUT": REQUEST_TIMEOUT,
    "OPENAI_API_KEY": OPENAI_API_KEY,
    "SESSIONS_FILE": SESSIONS_FILE,
}
app.include_router(setup_session_routes(session_manager, session_config))

# A chat's goal (keep working on one objective round after round)
from routes.goal_routes import setup_goal_routes

app.include_router(setup_goal_routes(session_manager))

# Admin Danger Zone wipes (Settings → System → Danger Zone)
from routes.admin_wipe_routes import setup_admin_wipe_routes

app.include_router(setup_admin_wipe_routes(session_manager))

from routes.device_routes import router as device_router

app.include_router(device_router)

from routes.plugin_routes import router as plugin_router

app.include_router(plugin_router)

# Per-user usage analytics + scoped storage management (Admin → Users workspace)
from routes.admin_usage_routes import setup_admin_usage_routes

app.include_router(setup_admin_usage_routes(auth_manager, session_manager))

# Model test suite: question catalog, unattended test runs, Claude as grader
from routes.modeltest_routes import setup_modeltest_routes

app.include_router(setup_modeltest_routes())

# Monitoring: live vLLM metrics, Prometheus history, container logs, who is
# using which model right now
from routes.monitoring_routes import setup_monitoring_routes

app.include_router(setup_monitoring_routes())

# Admin view of the code sandboxes: storage, files, limits per account
from routes.sandbox_admin_routes import setup_sandbox_admin_routes

app.include_router(setup_sandbox_admin_routes(auth_manager, session_manager))

# Subagent types defined as Markdown files (src/agent_types.py)
from routes.agent_types_routes import setup_agent_types_routes

app.include_router(setup_agent_types_routes())

from routes.skills_routes import setup_skills_routes

app.include_router(setup_skills_routes(skills_manager))

# Shared user-uploaded skills (Claude-style SKILL.md, DB-backed)
from routes.shared_skills_routes import setup_shared_skills_routes

app.include_router(setup_shared_skills_routes())

# Chat
from routes.chat_routes import setup_chat_routes

app.include_router(
    setup_chat_routes(
        session_manager,
        chat_handler,
        chat_processor,
        upload_handler,
        skills_manager=skills_manager,
    )
)

# Named AI endpoints (assistant profiles) + OpenAI-compatible API
from routes.assistant_routes import setup_assistant_routes

app.include_router(setup_assistant_routes(chat_processor, session_manager))

# History
from routes.history_routes import setup_history_routes

app.include_router(setup_history_routes(session_manager))

# Presets
from routes.preset_routes import setup_preset_routes

app.include_router(setup_preset_routes(preset_manager))

# Diagnostics
from routes.diagnostics_routes import setup_diagnostics_routes

app.include_router(setup_diagnostics_routes(rag_manager, rag_available))

# Cleanup
from routes.cleanup_routes import setup_cleanup_routes

app.include_router(setup_cleanup_routes(session_manager))

# Personal docs
from routes.personal_routes import setup_personal_routes

app.include_router(setup_personal_routes(personal_docs_mgr, rag_manager, rag_available))

# Embedding model management
from routes.embedding_routes import setup_embedding_routes

app.include_router(setup_embedding_routes())

from routes.rag_routes import setup_rag_routes

app.include_router(setup_rag_routes())

# Models
from routes.model_routes import setup_model_routes

app.include_router(setup_model_routes(model_discovery))

# Documents (artifacts/canvas)
from routes.document_routes import setup_document_routes

document_router = setup_document_routes(session_manager, upload_handler)
app.include_router(document_router)

# User Preferences
from routes.prefs_routes import setup_prefs_routes

app.include_router(setup_prefs_routes())

from routes.capabilities_routes import setup_capabilities_routes

app.include_router(setup_capabilities_routes())

# Usage stats (empty-chat home screen)
from routes.stats_routes import setup_stats_routes

app.include_router(setup_stats_routes())

# Background tasks (the chat's task tray)
from routes.bg_task_routes import setup_bg_task_routes

app.include_router(setup_bg_task_routes())

# Voice dictation (mic → ASR endpoint proxy)
from routes.voice_routes import setup_voice_routes

app.include_router(setup_voice_routes())

# Backup (export/import user data)
from routes.backup_routes import setup_backup_routes

app.include_router(setup_backup_routes(preset_manager, skills_manager))

from routes.font_routes import setup_font_routes

app.include_router(setup_font_routes())

# News-card thumbnails, proxied so the browser never hits the publishers directly
from routes.news_routes import setup_news_routes

app.include_router(setup_news_routes())

# Interactive answers: data refresh for declared sources, signed image proxy
from routes.ui_routes import setup_ui_routes

app.include_router(setup_ui_routes())


# MCP (Model Context Protocol)
from routes.mcp_routes import setup_mcp_routes
from src.agent_tools import set_mcp_manager
from src.mcp_manager import McpManager

mcp_manager = McpManager()
set_mcp_manager(mcp_manager)
app.include_router(setup_mcp_routes(mcp_manager))

from routes.sql_routes import setup_sql_routes

app.include_router(setup_sql_routes())

from routes.db_memory_routes import setup_db_memory_routes

app.include_router(setup_db_memory_routes())

from routes.project_routes import setup_project_routes

app.include_router(setup_project_routes())

from routes.user_memory_routes import setup_user_memory_routes

app.include_router(setup_user_memory_routes())
logger.info("MCP routes initialized")

from routes.sandbox_routes import setup_sandbox_routes

app.include_router(setup_sandbox_routes())
logger.info("Talos sandbox routes initialized")

# AI Interaction tools (session, RAG, UI control)
from src.ai_interaction import set_rag_manager as set_ai_rag_manager
from src.ai_interaction import set_session_manager as set_ai_session_manager

set_ai_session_manager(session_manager)
set_ai_rag_manager(rag_manager, personal_docs_mgr)
logger.info("AI interaction tools initialized (session, RAG, UI control)")

# API Tokens
from routes.api_token_routes import setup_api_token_routes

app.include_router(setup_api_token_routes())

logger.info("API token routes initialized")

# Outward-facing MCP server (POST /mcp) — exposes RAG + skills to external MCP
# clients. Gated by the rag:read / skills:read token scopes above, so it must be
# registered after the API-token routes that mint them.
from routes.mcp_public_routes import setup_mcp_public_routes

app.include_router(setup_mcp_public_routes(skills_manager))

logger.info("Public MCP server initialized at /mcp")

# Support tickets (user-filed, admin-triaged)
from routes.ticket_routes import setup_ticket_routes

app.include_router(setup_ticket_routes())

logger.info("Ticket routes initialized")

logger.info("Talos feature profile loaded: chat, auth/RBAC, uploads, documents, MCP, API tokens")

# ========= ROUTES (kept in app.py) =========


@app.get("/")
async def serve_index(request: Request):
    # The React UI (web/dist) is the only frontend. Its index has no inline
    # scripts, so no CSP nonce injection is needed (script-src includes 'self').
    # It gates itself, rendering login/setup screens from /api/auth/status.
    if os.path.exists(_WEB_INDEX):
        return HTMLResponse(_branded_index(), headers={"Cache-Control": "no-cache"})
    raise HTTPException(503, "web UI not built — run `npm run build` in web/")


@lru_cache(maxsize=1)
def _branded_index() -> str:
    """web/dist/index.html with the deployment's branding (TALOS_BRAND) baked in:
    tab title, favicon, and a <meta name="talos-brand"> the React app reads
    synchronously at boot — a meta tag rather than an inline script, which the
    CSP would block, and rather than a fetch, which would flash "Talos" first."""
    from core.branding import brand_public

    brand = brand_public()
    with open(_WEB_INDEX, encoding="utf-8") as f:
        page = f.read()
    page = re.sub(
        r"<title>.*?</title>", f"<title>{html.escape(brand['name'])}</title>", page, count=1
    )
    if brand["logoSmall"]:
        page = re.sub(
            r'<link rel="icon"[^>]*>',
            f'<link rel="icon" href="{brand["logoSmall"]}" />',
            page,
            count=1,
        )
    meta = f'<meta name="talos-brand" content="{html.escape(json.dumps(brand))}" />'
    return page.replace("</head>", f"  {meta}\n  </head>", 1)


@app.get("/branding/{which}")
async def serve_brand_logo(which: str):
    from core.branding import LOGO_TYPES, get_brand

    brand = get_brand()
    path = {"logo-small": brand.logo_small, "logo-large": brand.logo_large}.get(which)
    if not path:
        raise HTTPException(404, "no such logo")
    return FileResponse(
        path,
        media_type=LOGO_TYPES[os.path.splitext(path)[1].lower()],
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/pcm-capture.worklet.js")
async def serve_dictation_worklet():
    # Dictation AudioWorklet (useDictation.ts). Un-hashed dist-root file, so it
    # needs its own route: only /assets and /fonts get StaticFiles mounts, and
    # the CSP (script-src 'self') rules out inlining it as a blob: module.
    path = os.path.join(WEB_DIST, "pcm-capture.worklet.js")
    if os.path.exists(path):
        return FileResponse(
            path, media_type="text/javascript", headers={"Cache-Control": "no-cache"}
        )
    raise HTTPException(404, "worklet not built")


@app.get("/api/version")
async def get_version():
    # Deliberately coarse: this route is in AUTH_EXEMPT_EXACT, so anyone who can
    # reach the port gets this answer without logging in. The hand-bumped
    # APP_VERSION is safe to leak; the exact commit is not, because the repo is
    # public and a sha tells a visitor exactly which fixes this deployment is
    # still missing. Build identity lives on /api/version/build instead.
    from core.constants import APP_VERSION

    return {"version": APP_VERSION}


@app.get("/api/version/build")
async def get_build_info():
    """Exact build identity — which image this container was started from.

    NOT auth-exempt (the exemption list matches "/api/version" exactly), so the
    middleware requires a session cookie or API token here. That's the whole
    point: the update check needs the running sha, but only for someone already
    logged in.
    """
    from core.constants import APP_VERSION, BUILD_HASH, IMAGE_TAG

    return {"version": APP_VERSION, "build": BUILD_HASH, "tag": IMAGE_TAG}


@app.get("/api/version/updates")
async def get_version_updates():
    """Is a newer release published? Compares APP_VERSION to the latest tag.

    Also not auth-exempt, so only a logged-in user triggers the outbound call —
    an anonymous visitor can neither fingerprint the deployment nor make the
    server hit GitHub on demand.

    Every failure path returns latest == current, i.e. "you're up to date".
    A version banner is not worth surfacing an error for: an air-gapped box, a
    rate-limited API or a GitHub outage should look calm, not broken.
    """
    import httpx

    from core.constants import (
        APP_VERSION,
        IS_DEV_BUILD,
        UPDATE_CHECK_ENABLED,
        UPDATE_CHECK_REPO,
    )

    base = {"current": APP_VERSION, "latest": APP_VERSION, "dev": IS_DEV_BUILD}

    # A build that didn't come from a release tag has no version to compare —
    # saying "0.2.0 available" to someone running main would be noise, since
    # their build is likely ahead of it, not behind.
    if not UPDATE_CHECK_ENABLED or IS_DEV_BUILD:
        return {**base, "enabled": UPDATE_CHECK_ENABLED}

    try:
        # Short timeout on purpose: this runs while a settings dialog is
        # rendering, so a slow GitHub must not hold the panel hostage.
        async with httpx.AsyncClient(timeout=3.0) as client:
            resp = await client.get(
                f"https://api.github.com/repos/{UPDATE_CHECK_REPO}/releases/latest",
                headers={"Accept": "application/vnd.github+json"},
            )
            resp.raise_for_status()
            # tag_name comes back as "v0.2.0" and APP_VERSION is the same tag,
            # so these compare directly with no prefix juggling.
            latest = str(resp.json().get("tag_name") or "").strip()
    except Exception as e:
        logger.debug("version update check failed: %s", e)
        latest = ""

    return {**base, "latest": latest or APP_VERSION, "enabled": True}


@app.get("/api/health")
async def health_check() -> Dict[str, str]:
    return {"status": "healthy", "timestamp": datetime.utcnow().isoformat()}


@app.get("/api/ready")
async def readiness_check() -> JSONResponse:
    """Readiness / integrity self-check — DB, data dir, local-first storage.

    Unlike /api/health (liveness), this returns 503 unless every critical
    subsystem is whole, so an orchestrator can gate traffic on real readiness.
    """
    from src.readiness import check_readiness

    result = check_readiness()
    return JSONResponse(status_code=200 if result.get("ready") else 503, content=result)


@app.get("/api/runtime")
async def runtime_info() -> Dict[str, object]:
    in_docker = os.path.exists("/.dockerenv")
    if not in_docker:
        try:
            with open("/proc/1/cgroup", "r", encoding="utf-8", errors="ignore") as fh:
                cg = fh.read()
            in_docker = any(marker in cg for marker in ("docker", "containerd", "kubepods"))
        except Exception:
            in_docker = False
    ollama_url = (
        os.getenv("OLLAMA_BASE_URL")
        or os.getenv("OLLAMA_URL")
        or ("http://host.docker.internal:11434/v1" if in_docker else "http://127.0.0.1:11434/v1")
    )
    return {
        "in_docker": in_docker,
        "ollama_base_url": ollama_url,
    }


# ========= LIFECYCLE =========


@asynccontextmanager
async def _lifespan(app):
    """Modern lifespan context manager replacing deprecated @app.on_event."""
    # ── STARTUP ──
    await _startup_event()
    yield
    # ── SHUTDOWN ──
    await _shutdown_event()


app.router.lifespan_context = _lifespan


async def _startup_event():
    global upload_cleanup_task
    logger.info("Application starting up...")
    # Wipe any leftover incognito sessions from previous process — they're
    # ephemeral by design and must not survive a restart.
    try:
        from core.database import ChatMessage as _DbMsg
        from core.database import Session as _DbSess
        from core.database import SessionLocal as _SL

        _db = _SL()
        try:
            _ghosts = _db.query(_DbSess).filter(_DbSess.name.in_(("Nobody", "Incognito"))).all()
            for _g in _ghosts:
                _db.query(_DbMsg).filter(_DbMsg.session_id == _g.id).delete()
                _db.delete(_g)
            if _ghosts:
                _db.commit()
                logger.info(f"Purged {len(_ghosts)} leftover incognito session(s)")
        finally:
            _db.close()
    except Exception as e:
        logger.debug(f"Incognito purge skipped: {e}")

    # Saved values that are only a former default, such as a step cap of 20
    # nobody chose: removed once, so the installation follows today's default.
    try:
        from src.settings import drop_retired_defaults

        _dropped = drop_retired_defaults()
        if _dropped:
            logger.info(f"Dropped former defaults from settings.json: {', '.join(_dropped)}")
    except Exception as e:
        logger.warning(f"Former-default cleanup skipped: {e}")
    # Sandbox accounts of MCP sessions: removes those left from before this
    # start, then those of sessions idle for 30 minutes (src/mcp_sandbox.py).
    try:
        from src.mcp_sandbox import start_reaper

        start_reaper()
    except Exception as e:
        logger.warning(f"MCP sandbox cleanup not started: {e}")
    # Strong refs to fire-and-forget startup tasks. Without this, Python may
    # GC tasks created with `asyncio.create_task(...)` before they finish.
    _startup_tasks: list[asyncio.Task] = getattr(app.state, "_startup_tasks", [])
    app.state._startup_tasks = _startup_tasks
    if upload_cleanup_func:
        upload_cleanup_task = asyncio.create_task(upload_cleanup_func())
    # Always-on monitor that auto-continues the agent when a background bash
    # job (#!bg) finishes — re-invokes the turn with the job output.
    try:
        from src.bg_monitor import start_bg_monitor

        _startup_tasks.append(start_bg_monitor())
    except Exception as _e:
        logger.warning("Failed to start background-job monitor: %s", _e)

    # Outward-facing RAG service on its own port (src/rag_api.py). Shares this
    # process so it reuses the warm embedders and Qdrant clients; listens
    # separately so callers address the knowledge bases as their own service.
    try:
        from src import rag_api

        if rag_api.enabled():
            _startup_tasks.append(asyncio.create_task(rag_api.serve()))
    except Exception as _e:
        logger.warning("Failed to start RAG service (non-critical): %s", _e)

    # MCP servers can be slow or blocked by local tooling. Connect them after
    # the web server is accepting traffic instead of delaying the whole UI.
    async def _startup_mcp_connections():
        try:
            from src.builtin_mcp import register_builtin_servers

            await register_builtin_servers(mcp_manager)
        except BaseException as e:
            logger.warning(
                f"Built-in MCP registration failed (non-critical): {type(e).__name__}: {e}"
            )
        try:
            await asyncio.wait_for(mcp_manager.connect_all_enabled(), timeout=20)
        except asyncio.TimeoutError:
            logger.warning("User MCP startup timed out (non-critical)")
        except BaseException as e:
            logger.warning(f"MCP startup failed (non-critical): {type(e).__name__}: {e}")

    _startup_tasks.append(asyncio.create_task(_startup_mcp_connections()))

    # Chats that moved into a project while the sandbox couldn't take their files,
    # and those that became a project's when projects moved to the server.
    async def _merge_project_workspaces():
        try:
            from routes.session_routes import merge_pending_workspaces

            await asyncio.to_thread(merge_pending_workspaces)
        except Exception as e:
            logger.warning(f"Project workspace merge failed (non-critical): {e}")

    _startup_tasks.append(asyncio.create_task(_merge_project_workspaces()))

    # Pre-warm the RAG tool index off the request path. Loading the local
    # embedding model + opening ChromaDB + indexing the built-in tools is a
    # one-time ~1-3s cost that otherwise lands on the user's FIRST message
    # (showing up as a big `tool_selection` time). Doing it here makes the
    # first turn as fast as subsequent ones (warm embed ≈ a few ms).
    async def _warmup_tool_index():
        try:
            from src.tool_index import get_tool_index

            idx = await asyncio.to_thread(get_tool_index)
            if idx:
                await asyncio.to_thread(idx.get_tools_for_query, "warmup", 8)
                logger.info("[startup] Tool index pre-warmed")
        except Exception as e:
            logger.warning(f"Tool index warmup failed (non-critical): {type(e).__name__}: {e}")

    _startup_tasks.append(asyncio.create_task(_warmup_tool_index()))

    # Warmup: ping all known LLM endpoints to prime connections
    async def _warmup_endpoints():
        try:
            import httpx

            endpoints = model_discovery.get_endpoints() if model_discovery else []
            for ep in endpoints[:5]:
                url = ep.get("url", "").replace("/chat/completions", "/models")
                if url:
                    try:
                        async with httpx.AsyncClient(timeout=5.0) as client:
                            await client.get(url)
                        logger.info(f"Warmup ping OK: {url}")
                    except Exception as e:
                        logger.debug(f"Warmup ping failed for endpoint: {e}")
        except Exception as e:
            logger.debug(f"Warmup ping skipped: {e}")

    _startup_tasks.append(asyncio.create_task(_warmup_endpoints()))

    # Keep-alive: ping endpoints every 60 seconds to prevent cold starts
    async def _keepalive_loop():
        while True:
            try:
                await asyncio.sleep(60)
                await _warmup_endpoints()
            except Exception as e:
                logger.warning(f"Keepalive loop error: {e}")
                await asyncio.sleep(300)  # Back off on error

    _startup_tasks.append(asyncio.create_task(_keepalive_loop()))

    # Ship the repo's sample skills into the shared library so they appear in
    # Settings → Skills alongside user uploads. Non-destructive: a seeded skill
    # the user edited or deleted is never overwritten or restored (see
    # shared_skills.seed_sample_skills). Runs off the event loop — it touches
    # the DB and the filesystem.
    try:
        from services.memory import shared_skills as _shared_skills

        await asyncio.to_thread(_shared_skills.seed_sample_skills)
    except Exception as e:
        logger.warning(f"Sample-skill seeding skipped: {e}")

    # Disk-backed skills are not covered by the DB legacy-owner sweep. Repair
    # ownerless or deleted/test-owner SKILL.md files so strict owner filtering
    # does not make an existing library look empty after auth/account changes.
    try:
        import json as _json

        auth_path = "data/auth.json"
        with open(auth_path, encoding="utf-8") as f:
            users = _json.load(f).get("users", {})
        primary_owner = None
        for uname, udata in users.items():
            if udata.get("is_admin") is True:
                primary_owner = uname
                break
        if not primary_owner and users:
            primary_owner = next(iter(users))
        if primary_owner:
            changed = skills_manager.backfill_owner(primary_owner, set(users.keys()))
            if changed:
                logger.info("Assigned %s legacy skill file(s) to %s", changed, primary_owner)
    except Exception as e:
        logger.debug(f"Skill owner backfill skipped: {e}")

    # Periodic null-owner sweep — re-runs the legacy-owner assignment hourly
    # so any data created while auth was disabled / localhost-bypassed gets
    # claimed by the admin instead of staying world-visible (M19).
    async def _null_owner_sweep_loop():
        while True:
            try:
                await asyncio.sleep(3600)
                from core.database import _migrate_assign_legacy_owner

                await asyncio.to_thread(_migrate_assign_legacy_owner)
            except Exception as e:
                logger.debug(f"Null-owner sweep skipped: {e}")
                await asyncio.sleep(3600)

    _startup_tasks.append(asyncio.create_task(_null_owner_sweep_loop()))

    # Nightly skill audit — at ~02:00 local, test + judge a batch of the
    # least-recently-checked skills, auto-fixing/escalating weak ones (never
    # deletes). Rotates through the library so each night covers different
    # skills. Gated by the `skill_audit_nightly` setting (default on); hour via
    # `skill_audit_hour` (default 2), batch size via `skill_audit_batch` (8).
    async def _skill_audit_nightly_loop():
        from datetime import timedelta

        while True:
            try:
                from src.settings import get_setting

                hour = int(get_setting("skill_audit_hour", 2) or 2)
            except Exception:
                hour = 2
            now = datetime.now()
            nxt = now.replace(hour=hour % 24, minute=0, second=0, microsecond=0)
            if nxt <= now:
                nxt += timedelta(days=1)
            await asyncio.sleep(max(60, (nxt - now).total_seconds()))
            try:
                from src.settings import get_setting

                if not get_setting("skill_audit_nightly", True):
                    continue
                batch = int(get_setting("skill_audit_batch", 8) or 8)
                from routes.skills_routes import run_scheduled_skill_audit

                await run_scheduled_skill_audit(skills_manager, owner=None, max_skills=batch)
            except Exception as e:
                logger.warning(f"Nightly skill audit failed: {e}")

    _startup_tasks.append(asyncio.create_task(_skill_audit_nightly_loop()))

    # Skills kept in a Git repository (src/git_skills_sync.py). Nobody calls
    # update_rag for a changed skill, so each repository is checked on its own
    # interval; a tick with nothing due only reads the settings.
    async def _git_skills_loop():
        from src import git_skills_sync

        while True:
            try:
                await asyncio.to_thread(git_skills_sync.check_due)
            except Exception as e:
                logger.warning(f"Git skill check failed: {e}")
            await asyncio.sleep(60)

    _startup_tasks.append(asyncio.create_task(_git_skills_loop()))

    async def _start_services():
        from src import agent_plugins, speech_model

        # The speech server first: plugins are given its address.
        for work in (speech_model.add_configured_server, agent_plugins.restart_all):
            try:
                await asyncio.to_thread(work)
            except Exception as e:
                logger.warning("%s failed: %s", work.__name__, e)

    _startup_tasks.append(asyncio.create_task(_start_services()))

    # Model test suite (src/modeltest): runs go through this app's own routes,
    # and a test that was running when Talos stopped is continued.
    from src.modeltest import grader as _modeltest_grader
    from src.modeltest import runner as _modeltest_runner

    _modeltest_runner.attach(app, auth_manager)
    _modeltest_grader.register()
    _startup_tasks.append(asyncio.create_task(_modeltest_runner.resume_unfinished()))

    logger.info("Application startup complete")


async def _shutdown_event():
    logger.info("Application shutting down...")
    try:
        from src import rag_api

        rag_api.stop()
    except Exception as e:
        logger.warning(f"RAG service shutdown error: {e}")
    if upload_cleanup_task:
        upload_cleanup_task.cancel()
        try:
            await upload_cleanup_task
        except asyncio.CancelledError:
            pass
    # Disconnect all MCP servers
    try:
        await mcp_manager.disconnect_all()
    except Exception as e:
        logger.warning(f"MCP shutdown error: {e}")
    logger.info("Application shutdown complete")
