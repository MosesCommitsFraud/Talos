"""Per-deployment branding profiles (name, logos and a few defaults).

The code base stays "Talos"; a deployment picks a profile with
``TALOS_BRAND=<profile>`` in .env. A profile is a folder holding an optional
``brand.json`` plus optional ``logo-small.*`` (favicon, chat marker, home
screen) and ``logo-large.*`` (login screen, sidebar header). Anything a profile
leaves out falls back to the built-in Talos defaults.

``brand.json`` keys, all optional::

    {
      "name": "Acme AI",              product name in the UI and system prompt
      "language": "de",               UI language before a user picks one
      "accent": "#0a7d4f",            the one colour of the UI (#rrggbb)
      "dashboard_theme": "acme",      theme of sandbox/vendor/talos_dash.py
                                      (default: the profile name; unknown = Talos)
      "sql_headers": {"host": "acme-sql-host", ...}
                                      HTTP header names of the MCP SQL tool
                                      (host, database, user, password)
    }

A setting in .env still wins over the profile (e.g. TALOS_MCP_SQL_HEADER_HOST).

Without ``TALOS_BRAND`` the profile is ``talos``, unless the checkout itself
ships exactly one profile under ``branding/``: a copy of the code that carries
a single brand shows that brand with no configuration. An unknown or invalid
name falls back the same way.

Profiles are looked up in ``data/branding/<profile>`` first (host-only, never
committed) and then in the repo's ``branding/<profile>``.
"""

from __future__ import annotations

import html
import json
import logging
import os
import re
from dataclasses import dataclass, field
from functools import lru_cache

logger = logging.getLogger(__name__)

_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SEARCH_ROOTS = (
    os.path.join(_BASE_DIR, "data", "branding"),
    os.path.join(_BASE_DIR, "branding"),
)
LOGO_TYPES = {
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
}
DEFAULT_NAME = "Talos"
_PROFILE_NAME = re.compile(r"[a-z0-9_-]+")
_LANGUAGES = ("de", "en")
_HEX_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
SQL_HEADER_FIELDS = ("host", "database", "user", "password")
_HEADER_NAME = re.compile(r"[A-Za-z0-9-]{1,64}")


@dataclass(frozen=True)
class Brand:
    profile: str
    name: str
    logo_small: str | None  # absolute file path, or None for the built-in mark
    logo_large: str | None
    language: str | None = None  # UI language before a user picks one; None = browser
    accent: str | None = None  # UI colour as #rrggbb; None = the built-in one
    dashboard_theme: str = "talos"
    sql_headers: dict = field(default_factory=dict)  # field -> header name, may be partial


def _read_meta(path: str) -> dict:
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, ValueError) as e:
        logger.warning("Could not read %s: %s", path, e)
        return {}
    if not isinstance(meta, dict):
        logger.warning("%s is not a JSON object — ignored", path)
        return {}
    return meta


def _language(meta: dict) -> str | None:
    lang = str(meta.get("language") or "").strip().lower()
    return lang if lang in _LANGUAGES else None


def _accent(meta: dict) -> str | None:
    accent = str(meta.get("accent") or "").strip()
    return accent.lower() if _HEX_COLOR.fullmatch(accent) else None


def _sql_headers(meta: dict) -> dict:
    raw = meta.get("sql_headers")
    if not isinstance(raw, dict):
        return {}
    return {
        k: str(raw[k]).strip().lower()
        for k in SQL_HEADER_FIELDS
        if isinstance(raw.get(k), str) and _HEADER_NAME.fullmatch(raw[k].strip())
    }


def _find_logo(folder: str, stem: str) -> str | None:
    for ext in LOGO_TYPES:
        path = os.path.join(folder, stem + ext)
        if os.path.isfile(path):
            return path
    return None


def _profile_folder(profile: str) -> str | None:
    return next(
        (
            os.path.join(root, profile)
            for root in _SEARCH_ROOTS
            if os.path.isdir(os.path.join(root, profile))
        ),
        None,
    )


def _default_profile() -> str:
    """The profile used when TALOS_BRAND names none.

    Only the checkout's own ``branding/`` counts (the last search root): a
    host-only folder under ``data/branding`` is something an admin picks with
    TALOS_BRAND, it must not change what an unconfigured instance shows.
    """
    try:
        shipped = [
            name
            for name in os.listdir(_SEARCH_ROOTS[-1])
            if _PROFILE_NAME.fullmatch(name)
            and os.path.isdir(os.path.join(_SEARCH_ROOTS[-1], name))
        ]
    except OSError:
        shipped = []
    return shipped[0] if len(shipped) == 1 else "talos"


@lru_cache(maxsize=1)
def get_brand() -> Brand:
    default = _default_profile()
    profile = (os.getenv("TALOS_BRAND") or default).strip().lower()
    if not _PROFILE_NAME.fullmatch(profile):
        logger.warning("TALOS_BRAND=%r is not a valid profile name — using %s", profile, default)
        profile = default
    folder = _profile_folder(profile)
    if folder is None and profile != default:
        logger.warning("Branding profile %r not found — using %s", profile, default)
        profile, folder = default, _profile_folder(default)
    if folder is None:
        return Brand("talos", DEFAULT_NAME, None, None)

    meta = _read_meta(os.path.join(folder, "brand.json"))
    name = str(meta.get("name") or DEFAULT_NAME).strip() or DEFAULT_NAME
    theme = str(meta.get("dashboard_theme") or profile).strip().lower()

    brand = Brand(
        profile,
        name,
        _find_logo(folder, "logo-small"),
        _find_logo(folder, "logo-large"),
        language=_language(meta),
        accent=_accent(meta),
        dashboard_theme=theme if _PROFILE_NAME.fullmatch(theme) else profile,
        sql_headers=_sql_headers(meta),
    )
    logger.info(
        "Branding: profile=%s name=%r small_logo=%s large_logo=%s",
        brand.profile,
        brand.name,
        bool(brand.logo_small),
        bool(brand.logo_large),
    )
    return brand


def brand_public() -> dict:
    """What the web UI needs; embedded into index.html as a <meta> tag."""
    b = get_brand()
    return {
        "name": b.name,
        "logoSmall": "/branding/logo-small" if b.logo_small else None,
        "logoLarge": "/branding/logo-large" if b.logo_large else None,
        "language": b.language,
        "accent": b.accent,
    }


def brand_file(which: str) -> tuple[str, str] | None:
    """Path and media type of what ``/branding/<which>`` serves, or None."""
    b = get_brand()
    logo = {"logo-small": b.logo_small, "logo-large": b.logo_large}.get(which)
    return (logo, LOGO_TYPES[os.path.splitext(logo)[1].lower()]) if logo else None


def branded_page(page: str) -> str:
    """The UI's index.html with the profile baked in: tab title, favicon, and
    a <meta name="talos-brand"> the React app reads synchronously at boot. A meta
    tag rather than an inline script, which the CSP would block, and rather than a
    fetch, which would flash "Talos" first."""
    b = get_brand()
    page = re.sub(
        r"<title>.*?</title>", lambda _: f"<title>{html.escape(b.name)}</title>", page, count=1
    )
    if b.logo_small:
        page = re.sub(
            r'<link rel="icon"[^>]*>',
            '<link rel="icon" href="/branding/logo-small" />',
            page,
            count=1,
        )
    meta = f'<meta name="talos-brand" content="{html.escape(json.dumps(brand_public()))}" />'
    return page.replace("</head>", f"  {meta}\n  </head>", 1)


# Neutral names of the MCP SQL tool's connection headers. A profile can rename
# them (brand.json "sql_headers"), TALOS_MCP_SQL_HEADER_<FIELD> in .env wins
# over both.
DEFAULT_SQL_HEADERS = {f: f"talos-sql-{f}" for f in SQL_HEADER_FIELDS}


def sql_header_names() -> dict:
    """field -> HTTP header name for host, database, user and password."""
    profile = get_brand().sql_headers
    names = {}
    for f in SQL_HEADER_FIELDS:
        env = (os.getenv(f"TALOS_MCP_SQL_HEADER_{f.upper()}") or "").strip()
        names[f] = env or profile.get(f) or DEFAULT_SQL_HEADERS[f]
    return names
