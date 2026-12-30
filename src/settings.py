# src/settings.py
"""Centralized settings and features management.

Single source of truth for reading/writing data/settings.json and data/features.json.
All modules should import from here instead of accessing files directly.
"""

import json
import logging
import time
from typing import Any

from src.constants import FEATURES_FILE, SETTINGS_FILE

logger = logging.getLogger(__name__)

# Tiny TTL cache for settings/features. get_setting() is called on hot paths
# (every chat, every preprocess); without this it re-parses the JSON each call.
# Picks up edits within _CACHE_TTL seconds, which is fine for human-edited config.
_CACHE_TTL = 2.0
_settings_cache: tuple[float, dict] | None = None
_features_cache: tuple[float, dict] | None = None


def _invalidate_caches():
    global _settings_cache, _features_cache
    _settings_cache = None
    _features_cache = None


# ── Default values ──

DEFAULT_SETTINGS = {
    # Auto-compaction triggers when context usage crosses this fraction of the
    # model's window (0.3–0.95; values >1 are read as percent, e.g. 70 → 0.70).
    "compact_threshold": 0.85,
    # Who writes the summary when a conversation is compacted. "main": the
    # chat's own model writes a structured checkpoint from the prompt the
    # server already has cached, after large old tool results were pruned
    # (which alone is often enough). "utility": the previous behaviour, the
    # helper model summarizes a transcript cut to 2,000 characters per message.
    "compaction_model": "main",
    # Wording of the system prompt and the tool descriptions, see
    # src/prompt_style.py. "lean": one short, calm prompt without the
    # contradictions and repetitions of the grown one. "classic": the previous
    # texts, kept so the two can be compared on the loop figures of real turns.
    "agent_prompt_style": "lean",
    # Headroom-style compression of large tool outputs (JSON crushing, log
    # collapsing, head/tail trimming) with reversible retrieval via the
    # expand_output tool. See src/context_optimizer.py.
    "context_compression": True,
    "image_gen_enabled": False,
    "image_model": "",
    "image_quality": "medium",
    "vision_model": "",
    "vision_enabled": True,
    # Ordered fallback chain for the Vision model (image analysis, OCR, tagging).
    "vision_model_fallbacks": [],
    # Public base URL used to build clickable deep-links in outgoing alerts
    # (e.g., urgency alert email). Example: "https://chat.example.com"
    "app_public_url": "",
    "tts_enabled": False,
    "tts_provider": "disabled",
    "tts_model": "tts-1",
    "tts_voice": "alloy",
    "tts_speed": "1",
    "stt_enabled": False,
    "stt_provider": "disabled",
    "stt_model": "base",
    "stt_language": "",
    "research_endpoint_id": "",
    "research_model": "",
    "research_search_provider": "",
    "research_max_tokens": 16384,
    "research_extraction_timeout_seconds": 90,
    # Lightweight planning/query LLM calls happen before any search starts.
    # Keep them separately tunable so slow local backends are not capped by
    # the old 30s/60s per-call defaults.
    "research_planning_timeout_seconds": 90,
    "research_query_timeout_seconds": 90,
    "research_extraction_concurrency": 3,
    # Hard wall-clock cap on a single deep-research run. The previous 600s
    # (10 min) default cut off slow local / edge LLMs mid-synthesis; 1800s
    # (30 min) is comfortable for most local setups while still bounding
    # runaway jobs. Set to 0 to disable the cap entirely (unlimited) — only
    # for very long deep-research runs, since a stalled job then runs an
    # unbounded model/API bill. Other values are bounded to [60, 86400].
    # Tune via Settings or by editing data/settings.json.
    "research_run_timeout_seconds": 1800,
    "agent_max_tool_calls": 0,
    # How many independent tool calls from ONE round may run at the same time.
    # The model regularly emits several unrelated lookups per round (three
    # web_fetches, a knowledge search plus a SQL query); running them serially
    # costs the sum of their latencies instead of the max. Only read-only,
    # IO-bound tools are ever overlapped — see _PARALLEL_EXTERNAL_TOOLS in
    # src/agent_loop.py. 1 = disabled (strictly sequential, the old behaviour).
    "agent_tool_parallelism": 4,
    # Subagents (`delegate`, src/subagents.py): parallel read-only helper turns.
    # Reasoning off|low|medium|high — off by default: they read and extract,
    # and a thinking pass each costs more wall-clock than parallelism saves.
    # Parallelism 3 suits a single GPU server (vLLM batches, bandwidth-bound decode).
    "subagents_enabled": True,
    # Interactive answers (`render_ui`, src/interactive_ui.py): the model may
    # answer with a sandboxed HTML/CSS/JS UI rendered inline in the chat. Off
    # until rolled out — small local models produce broken JS more often.
    "interactive_answers_enabled": False,
    # Maps in interactive answers (Leaflet in the frame). The tile server is
    # always OpenStreetMap, used under its tile usage policy: attribution always
    # shown, on-demand tiles only, origin-only Referer (src/interactive_ui.py).
    "ui_maps_enabled": True,
    # Tiles are fetched by Talos and cached on disk (src/tile_proxy.py): size
    # limit of that cache, and a contact (URL or e-mail) OSM's operators can
    # reach — sent in the User-Agent. Not in the UI: the cache size rarely needs
    # a change, and the contact falls back to app_public_url.
    "ui_map_cache_mb": 1024,
    "ui_map_contact": "",
    "subagent_reasoning": "off",
    "subagent_parallelism": 3,
    # Steps per subagent; 0 = no limit (see subagents.subagent_round_limit).
    # What ends a subagent that goes wrong is the repeat guard and
    # subagent_max_runtime_s, not a count of steps.
    "subagent_max_rounds": 0,
    # With a limit set above, the least a research subagent of a deep-research
    # turn gets (src/deep_research.py); 0 = no limit for those.
    "deep_research_subagent_max_rounds": 0,
    "subagent_max_runtime_s": 900,
    # Own (smaller, faster) model for subagents; empty = the chat's model.
    "subagent_endpoint_id": "",
    "subagent_model": "",
    # Per-message agent step cap. 0 = no cap: a turn takes as many steps as the
    # work needs, and what ends a turn that goes nowhere is the loop-breaker
    # (repeated calls, lookups that find nothing new, empty rounds), not a
    # count. Set a number (1..1000) to cap it anyway.
    "agent_max_rounds": 0,
    # Offer the model `run_tool_script`: a Python script that calls tools itself
    # (database, web, knowledge) in a loop and prints only its conclusion, so
    # many lookups cost one step and their raw results stay out of the context
    # (src/tool_script.py). It is one more tool in every prompt (about 400
    # tokens); in the loop eval's task of sixteen pages, turns that used a
    # script took about a fifth fewer input tokens. Switch it off where such
    # tasks do not come up.
    "tool_scripts_enabled": True,
    # MCP tools sent with full schemas on every request instead of through the
    # tool catalog (find_tools/run_tool), as {server_id: [tool names]}. Set per
    # tool in Settings → MCP servers; see src/tool_catalog.split_tools.
    "mcp_always_loaded": {},
    # Storage limit of a sandbox account's files in MB (0 = none), and limits
    # for single accounts ({account: MB}; a user name, or a project's
    # workspace ref). Enforced by the sandbox daemon as a soft limit: above it,
    # no new code runs and no files are written until something is deleted.
    # Set in Settings → Sandboxes.
    "sandbox_quota_default_mb": 0,
    "sandbox_quota_mb": {},
    # Tool calls one script may make before it is stopped (endless-loop guard).
    "tool_script_max_calls": 50,
    # How many rounds a goal may take before it stops and asks the user
    # (/goal, src/goals.py). A round is one whole turn, however many steps it
    # has. Resuming at the limit grants the same number again. 0 = no limit.
    "goal_max_rounds": 256,
    # DB-mode (query_sql button) round ceiling. Big schemas need many
    # list_tables/describe/SELECT round-trips to navigate, so DB turns raise
    # a configured cap to this floor. Only ever raises agent_max_rounds, never
    # lowers it, and has no effect while agent_max_rounds is 0.
    "agent_max_rounds_db": 100,
    "agent_input_token_budget": 6000,
    # Ceiling on the *auto-derived* input budget that #1230 introduced. Has
    # no effect when `agent_input_token_budget` is explicitly set (the user's
    # value is honoured regardless). Default matches
    # `src.context_budget.DEFAULT_HARD_MAX`; lower this for cost-paranoid
    # setups, raise it on premium APIs with very large windows that you
    # want to actually use (e.g. 900_000 to fill a 1M-context model). See
    # `compute_input_token_budget` in src/context_budget.py.
    "agent_input_token_hard_max": 200_000,
    "agent_stream_timeout_seconds": 300,
    # Give the model back what it thought in earlier steps. A thinking model
    # writes its reasoning before each tool call; without this, every earlier
    # step reaches it with an empty thinking block, so the plan it made is gone
    # by the next step. On: the reasoning of every step is sent back with the
    # conversation (and stored with the turn, so later turns replay it
    # byte-identical and the prefix cache stays warm). The cost is context: the
    # thinking of all earlier steps stays in the prompt. Applies to self-hosted
    # OpenAI-compatible servers (vLLM), whose chat template has to render it —
    # check with scripts/reasoning_passback_probe.py. Off by default: measure
    # answer quality and context growth with your own evaluation before
    # switching it on.
    "reasoning_passback": False,
    # How often one model call is sent again when the server was busy or
    # briefly gone before it produced anything, or answered with nothing at
    # all. The pause doubles from half a second to ten seconds. 0 = never.
    "llm_stream_retries": 5,
    # Replay past turns' tool calls and outputs into the prompt, so the model
    # can see what it already did instead of only its own final prose. The data
    # is already persisted in the assistant message's metadata.tool_events; these
    # bound how much of it is fed back. See src/history_replay.py.
    "history_tool_replay_enabled": True,
    # All four replay caps default to 0 = UNBOUNDED, i.e. replay is lossless.
    # Capping them is gradual, silent context loss — the thing compaction exists
    # to replace. Growth is bounded instead by compaction at `compact_threshold`,
    # which summarizes the older half of the conversation AND prunes those
    # messages from stored history, so their tool records stop being replayed.
    # Unbounded also keeps the prompt prefix append-only, which is friendlier to
    # vLLM prefix caching than a newest-first budget whose contents shift as the
    # conversation grows.
    #
    # Raise them off 0 only if prefill latency becomes the problem: a single
    # heavy turn (20 rounds × 10k output) is ~200k chars ≈ 60k tokens of replay.
    # Per generic tool call:
    "history_tool_output_max_chars": 0,
    # Per RETRIEVAL call (search_knowledge, web_fetch, web_search). Worth keeping
    # at least as generous as the generic cap if you do set limits: this output
    # is the evidence an answer rests on, and re-running a retrieval can return
    # different passages, so a truncated head invites filling the gap from memory.
    "history_retrieval_output_max_chars": 0,
    # Per turn, across all of that turn's calls:
    "history_tool_turn_max_chars": 0,
    # Across the whole conversation. When set, it is spent newest-first: older
    # tool records are dropped whole rather than everything shrinking evenly.
    "history_tool_total_max_chars": 0,
    # Extra directory roots that read_file / write_file may access, in
    # addition to the built-in project data/ and system temp dirs. Each
    # entry is an absolute path. Sensitive subpaths (.ssh, .gnupg, shell
    # rc files, SSH key files) are always blocked regardless of roots.
    "tool_path_extra_roots": [],
    "sql_database": {"enabled": False},
    # Base URL of the SearxNG instance behind the web_search tool. Empty = use
    # the SEARXNG_URL env var, which defaults to the bundled compose service.
    # Set this only to point at a SearxNG you run elsewhere.
    "searxng_url": "",
    # Who answers web_search: "searxng" (free, self-hosted, the default) or
    # one of the providers in src/search_providers.py, each with its own
    # web_search_<id>_* settings (added below the dict from that registry). A
    # provider is used only when its required fields are filled in; otherwise,
    # and whenever it fails, the search falls back to SearxNG. Keys are stored
    # encrypted and never sent back to the browser.
    "web_search_provider": "searxng",
    # Keep internal knowledge out of outbound search queries: refuses a
    # web_search whose wording is copied from the documents retrieved for the
    # same turn, and adds the matching confidentiality rule to the prompt.
    # See src/web_leak_guard.py. Off = the model may search for anything.
    "web_leak_guard": True,
    # Domain policy for web_search results and web_fetch. Blocklist always
    # wins; a NON-EMPTY allowlist means only those domains (and their
    # subdomains) may be used at all. Entries may be bare hosts or full URLs.
    "web_domain_allowlist": [],
    "web_domain_blocklist": [],
    # Outward MCP server (/mcp), i.e. what external clients (Claude Desktop,
    # Claude Code, other agents) may reach through an API token. Deliberately its own
    # block rather than reusing the settings above: the agent running inside a
    # logged-in browser session and a long-lived bearer token sitting on some
    # other machine are different trust levels, so they get different policy.
    # See src/mcp_settings.py for how these are resolved.
    "mcp_web_enabled": True,
    # True = the web_* settings above apply to MCP callers verbatim. False =
    # the mcp_web_* values below apply instead, and the web-UI policy is
    # ignored for /mcp.
    "mcp_web_inherit": True,
    "mcp_web_searxng_url": "",
    "mcp_web_domain_allowlist": [],
    "mcp_web_domain_blocklist": [],
    # Defaults an MCP caller gets when it doesn't ask for a specific size.
    # Its own request still wins, bounded by src/web_search.py's hard caps.
    "mcp_web_max_results": 6,
    "mcp_web_max_fetch_chars": 8000,
    # Which web tools go out. Dropping web_fetch leaves a caller able to see
    # what exists without turning this instance into a proxy for reading it.
    "mcp_web_tools": ["web_search", "web_fetch"],
    # SearxNG's safe-search level for MCP callers only (0 off, 1 moderate,
    # 2 strict). The in-app agent always searches at 0.
    "mcp_web_safesearch": 0,
    # RAG over MCP. `mcp_rag_enabled` is the family switch; the two lists below
    # narrow *what* goes out once it is on.
    "mcp_rag_enabled": True,
    # True = every knowledge base in the registry (src/rag_registry.py) is
    # reachable over /mcp. False = only the base ids in mcp_rag_allowed: a base
    # left out is missing from rag_list_collections and refused by name, so an
    # external token can hold a narrower view of the instance than the browser
    # agent does.
    "mcp_rag_inherit": True,
    "mcp_rag_allowed": [],
    # Which rag_* tools external clients may call at all. Default is all four;
    # dropping rag_get_document, for instance, leaves a caller able to search
    # and cite passages but not to pull whole documents out of the instance.
    # A tool not named here never leaves — including one added in a later
    # version, which has to be enabled deliberately.
    "mcp_rag_tools": [
        "rag_query",
        "rag_list_collections",
        "rag_list_documents",
        "rag_get_document",
    ],
    # Ceiling on rag_query's topK for MCP callers. A smaller request of their
    # own still wins, as does a smaller pipeline default — this only stops an
    # external client asking for twenty passages a call.
    "mcp_rag_max_results": 10,
    # Namespaces (src/rag_scopes.py) an MCP caller may address with rag_query's
    # `scope` argument. Empty — the default — means none: the SQL schema files in
    # the mini RAGs stay out of reach, exactly as they are for ordinary in-app
    # retrieval. Naming one here opens it deliberately.
    "mcp_rag_allowed_scopes": [],
    # Git repositories update_rag syncs the knowledge bases from, one of them the
    # default, each saying which folder goes to which base (src/rag_git_sync.py).
    "rag_git_repos": [],
    # True = a caller on the token-free network (MCP_OPEN_NETWORKS) may start
    # update_rag without a token. From anywhere else it always takes one.
    "mcp_update_rag_open": False,
    "mcp_skills_enabled": True,
    # SQL-only sandbox tool. Credentials remain request-local HTTP headers.
    "mcp_sql_enabled": True,
    # Domains the SQL sandbox completes a short host name with, comma- or
    # space-separated ("corp.example": sqlserver -> sqlserver.corp.example).
    # For a Docker host without a DNS search list of its own.
    "mcp_sql_dns_search": "",
    # The `sandbox` tool: Python in the code sandbox for an external client, one
    # sandbox account per MCP session (src/mcp_sandbox.py).
    "mcp_sandbox_enabled": True,
    # True = expose exactly the published library the web UI serves (one
    # library, no second copy). False = only the skills named in
    # mcp_skills_allowed leave the instance.
    "mcp_skills_inherit": True,
    "mcp_skills_allowed": [],
    # Which of the skills_* tools go out.
    "mcp_skills_tools": [
        "skills_list",
        "skills_search",
        "skills_get",
        "skills_read_reference",
    ],
    # Each published skill is ALSO offered as its own skill_<slug> tool. Off
    # leaves the skills_* tools alone but stops a large library from filling a
    # client's tool palette (and from listing every procedure by name).
    "mcp_skills_per_skill_tools": True,
    # Calls one API token may make to /mcp per minute. 0 = no limit, which is
    # the default so an upgrade cannot throttle a working integration.
    "mcp_rate_limit_per_minute": 0,
    "rag_pipeline": {},
    "disabled_tools": [
        "generate_image",
    ],
    "task_endpoint_id": "",
    "task_model": "",
    # Admin-set custom display names for models, keyed by raw model id
    # (e.g. {"qwen3-llm": "Qwen 3"}). Applies for every user — only changes
    # how the model is labelled in the UI, never what's sent to the backend.
    "model_display_names": {},
    "default_endpoint_id": "",
    "default_model": "",
    # Ordered fallback chain for the default chat model. Each entry is
    # {"endpoint_id": "...", "model": "..."}. If the primary model fails
    # before producing output (endpoint offline / errors), the chat
    # dispatch retries the next entry in order.
    "default_model_fallbacks": [],
    "utility_endpoint_id": "",
    "utility_model": "",
    # Ordered fallback chain for the Utility model (summarization, naming,
    # tidy actions, etc.).
    "utility_model_fallbacks": [],
    # Speech to text (src/speech_model.py): a server of type "speech" from the
    # model list. Empty = the first one; empty model = the server is asked.
    "speech_endpoint_id": "",
    "speech_model": "",
    "speech_endpoint_added": False,
    # Monitoring page (src/monitoring). Prometheus for history: empty = look
    # for one on :9090 of the model hosts. Docker API (a read-only socket
    # proxy, see docker-compose.monitoring.yml) for container logs: empty =
    # env DOCKER_API_URL. Extra targets: comma-separated model server URLs
    # that are not set up as endpoints but should still be watched.
    "monitoring_prometheus_url": "",
    "monitoring_docker_url": "",
    "monitoring_extra_targets": "",
    # Always-on custom system prompt. Prepended to every chat's system context
    # (before any preset prompt) and never shown in the chat transcript. Empty
    # string disables it. See routes/chat_helpers.py build_chat_context.
    "custom_system_prompt": "",
    # Skills: minimum self-reported confidence for an auto-written (LLM-authored)
    # DRAFT skill to be injected into the agent prompt. Published skills always
    # qualify. Keeps low-confidence auto-skills out of context until they're
    # vetted/published. 0 disables the gate.
    "skill_autosave_min_confidence": 0.85,
    # Max relevant skills injected into the prompt for one request. The skills
    # library can grow beyond this; cleanup/retirement is an explicit review flow.
    "skill_max_injected": 3,
    # Reminders
    "reminder_channel": "browser",  # "browser" | "email" | "ntfy"
    "reminder_llm_synthesis": False,
    "reminder_ntfy_topic": "Reminders",
    "reminder_email_to": "",
    # Keyboard shortcuts (action: key combination)
    "keybinds": {
        "search": "ctrl+k",
        "toggle_sidebar": "ctrl+b",
        "new_session": "ctrl+alt+n",
        "star_session": "ctrl+alt+s",
        "delete_session": "ctrl+alt+d",
        "admin_panel": "ctrl+shift+u",
        "cancel": "escape",
    },
}

# The web-search providers' own settings (keys, URLs, engine ids), one set per
# provider in src/search_providers.py, all empty by default.
from src.search_providers import default_settings as _search_provider_settings  # noqa: E402

DEFAULT_SETTINGS.update(_search_provider_settings())

DEFAULT_FEATURES = {
    "document_editor": True,
    "rag": True,
    "sensitive_filter": True,
    "gallery": False,
}


# ── Settings (data/settings.json) ──


def load_settings() -> dict:
    """Load settings merged with defaults. Always returns a complete dict."""
    global _settings_cache
    now = time.monotonic()
    if _settings_cache and (now - _settings_cache[0]) < _CACHE_TTL:
        return _settings_cache[1]
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if not isinstance(saved, dict):
            raise ValueError("settings must be an object")
        merged = {**DEFAULT_SETTINGS, **saved}
    except (FileNotFoundError, PermissionError, json.JSONDecodeError, ValueError):
        merged = dict(DEFAULT_SETTINGS)
    _settings_cache = (now, merged)
    return merged


def _raw_saved_settings() -> dict:
    """The settings file as written, WITHOUT defaults merged in."""
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            saved = json.load(f)
        return saved if isinstance(saved, dict) else {}
    except (FileNotFoundError, PermissionError, json.JSONDecodeError, ValueError):
        return {}


def save_settings(settings: dict):
    """Persist settings to disk (atomic; see core.atomic_io).

    Default-valued keys that were not already in the file are dropped. Callers
    overwhelmingly do ``settings = load_settings(); settings[k] = v;
    save_settings(settings)``, and load_settings merges all of
    DEFAULT_SETTINGS — so without this prune, every save rewrites the entire
    default set into the file. That is how `agent_input_token_budget` ended up
    persisted at its 6000 default by an unrelated RAG config save. Keys the
    user really did set (present with a non-default value, or already in the
    file) are preserved untouched.
    """
    from core.atomic_io import atomic_write_json

    if isinstance(settings, dict):
        previously_saved = _raw_saved_settings()
        settings = {
            k: v
            for k, v in settings.items()
            if k in previously_saved or k not in DEFAULT_SETTINGS or v != DEFAULT_SETTINGS[k]
        }
    atomic_write_json(SETTINGS_FILE, settings, indent=2)
    _invalidate_caches()


# Defaults that changed, with the value they had before. Until the prune in
# save_settings, every save wrote all defaults into settings.json, so an
# installation that never touched one of these still carries the old default
# as if an admin had chosen it. The Dev system kept a step cap of 20 that way
# after the default became "no cap", and 15 of 351 model-test runs ended on it.
_RETIRED_DEFAULTS = {"agent_max_rounds": 20}
# Saved in settings.json: the keys already checked, so each is dropped at most
# once and a value an admin sets afterwards stays, even if it equals the old one.
RETIRED_DEFAULTS_MARK = "_retired_defaults_checked"


def drop_retired_defaults() -> list:
    """Once per installation, remove saved values that are a former default.

    Returns the keys it removed. Run at startup.
    """
    from core.atomic_io import atomic_write_json

    saved = _raw_saved_settings()
    checked = saved.get(RETIRED_DEFAULTS_MARK)
    checked = checked if isinstance(checked, list) else []
    pending = [k for k in _RETIRED_DEFAULTS if k not in checked]
    if not pending:
        return []
    dropped = [k for k in pending if k in saved and saved[k] == _RETIRED_DEFAULTS[k]]
    for key in dropped:
        del saved[key]
    saved[RETIRED_DEFAULTS_MARK] = sorted(set(checked) | set(pending))
    atomic_write_json(SETTINGS_FILE, saved, indent=2)
    _invalidate_caches()
    return dropped


def get_setting(key: str, default: Any = None) -> Any:
    """Read a single setting value."""
    return load_settings().get(key, default)


def is_setting_overridden(key: str) -> bool:
    """True if ``key`` is saved with a value that DIFFERS from its default.

    ``load_settings`` merges DEFAULT_SETTINGS with the saved file, so a value
    equal to its default is indistinguishable from "never set" via get_setting.
    Callers that need to treat an explicit user choice differently from the
    default (e.g. adaptive budgets) use this to read the raw saved file.

    Presence alone is NOT enough, because it does not imply intent: several
    routes persist settings as ``save_settings(load_settings())``, which writes
    every merged DEFAULT_SETTINGS key to disk. Saving unrelated RAG or SQL
    config therefore used to make `agent_input_token_budget` look explicit at
    its 6000 default — which pinned the input budget to 6000 on a 262k model,
    held tool-output compression at full aggression forever, and trimmed
    history to 6000 tokens. A value equal to the default is treated as "not
    overridden": it selects the same behaviour either way, so the only thing
    lost is the false intent signal.
    """
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if not isinstance(saved, dict) or key not in saved:
            return False
        return saved[key] != DEFAULT_SETTINGS.get(key)
    except (FileNotFoundError, json.JSONDecodeError):
        return False


# Per-user settings (user prefs override the global admin default). Used for
# keys that a user is allowed to choose individually — currently the vision
# model + image-generation model. The owner argument is the authed username
# resolved by FastAPI deps; an empty/None owner falls through to the global.
_PER_USER_KEYS = {
    "vision_model",
    "vision_enabled",
    "vision_model_fallbacks",
    "image_model",
    "image_gen_enabled",
    "image_quality",
    # Default chat endpoint / model — without per-user resolution every new
    # account inherited whatever the most-recent admin picked, which then
    # got injected into the chat composer on first open.
    "default_endpoint_id",
    "default_model",
    "default_model_fallbacks",
    "utility_endpoint_id",
    "utility_model",
    "utility_model_fallbacks",
    "research_endpoint_id",
    "research_model",
}


def get_user_setting(key: str, owner: str = "", default: Any = None) -> Any:
    """Resolve `key` from the caller's per-user prefs first, falling back to
    the global setting. Only the small whitelist in `_PER_USER_KEYS` is
    eligible — for any other key this is equivalent to `get_setting(key)`.

    Falls back gracefully if the prefs module can't be imported (cycle/early
    boot) — admin-global settings keep working.
    """
    if owner and key in _PER_USER_KEYS:
        try:
            from routes.prefs_routes import _load_for_user

            prefs = _load_for_user(owner) or {}
            if key in prefs and prefs[key] not in (None, ""):
                return prefs[key]
        except Exception:
            pass
    return get_setting(key, default)


# ── Features (data/features.json) ──


def load_features() -> dict:
    """Load feature flags merged with defaults."""
    global _features_cache
    now = time.monotonic()
    if _features_cache and (now - _features_cache[0]) < _CACHE_TTL:
        return _features_cache[1]
    try:
        with open(FEATURES_FILE, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if not isinstance(saved, dict):
            raise ValueError("features must be an object")
        merged = {**DEFAULT_FEATURES, **saved}
    except (FileNotFoundError, json.JSONDecodeError, ValueError):
        merged = dict(DEFAULT_FEATURES)
    _features_cache = (now, merged)
    return merged


def save_features(features: dict):
    """Persist feature flags to disk (atomic)."""
    from core.atomic_io import atomic_write_json

    atomic_write_json(FEATURES_FILE, features, indent=2)
    _invalidate_caches()
