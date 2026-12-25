"""
Authentication module — multi-user password hashing, session tokens, config persistence.
Config stored in data/auth.json. Uses bcrypt directly.
"""

import json
import logging
import os
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import bcrypt
import pyotp

logger = logging.getLogger(__name__)


from core.atomic_io import atomic_write_json as _atomic_write_json  # noqa: E402

DEFAULT_PRIVILEGES = {
    "can_use_agent": True,
    "can_use_browser": True,
    "can_use_documents": True,
    "can_use_research": True,
    "can_generate_images": True,
    "can_manage_memory": True,
    # Tool-group privileges. These replace what used to be a hard-coded
    # admin-only blocklist (src/tool_security.NON_ADMIN_BLOCKED_TOOLS), so an
    # admin can hand the shell or the file tools to a regular user from the
    # users panel instead of having to promote them. The mapping from key to
    # tool names lives in src/tool_security.TOOL_PRIVILEGE_GROUPS.
    #
    # The three defaulting to True run inside the per-chat sandbox and touch
    # only the caller's own data; the three defaulting to False reach instance
    # configuration, stored credentials, or arbitrary outbound calls, so they
    # stay admin-only until someone deliberately grants them.
    "can_use_shell": True,
    "can_use_files": True,
    "can_search_chats": True,
    "can_use_mcp": False,
    "can_use_vault": False,
    "can_manage_instance": False,
    "max_messages_per_day": 0,
    "allowed_models": [],
}

# Admins get everything
ADMIN_PRIVILEGES = {
    k: (True if isinstance(v, bool) else (0 if isinstance(v, int) else []))
    for k, v in DEFAULT_PRIVILEGES.items()
}

DEFAULT_AUTH_PATH = os.path.join(Path(__file__).parent.parent, "data", "auth.json")

# Usernames the auth + middleware layer reserve as internal "synthetic owner"
# sentinels; they must never belong to a real account. The most dangerous is
# "internal-tool": `core.middleware.require_admin` treats any request whose
# `current_user == "internal-tool"` as the in-process tool loopback and grants
# admin, and because the cookie auth path sets `current_user` to the raw
# username, an account literally named "internal-tool" would be silently
# treated as an admin by every `require_admin`-gated route. "api" collides with
# the bearer-token owner-attribution sentinel. "demo"/"system" round out the
# synthetic-owner set the rest of the codebase already special-cases (see
# `_SYNTHETIC_OWNERS` in routes/assistant_routes.py and the matching guards in
# src/task_scheduler.py / routes/research_routes.py) — a real account with one
# of those names would be denied an assistant and inconsistently owner-scoped.
# Refuse to create or rename into any of them so the sentinels can't be
# impersonated. (Keep this in sync with that synthetic-owner set.)
RESERVED_USERNAMES = frozenset({"internal-tool", "api", "demo", "system"})


def _hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def _verify_password(password: str, hashed: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), hashed.encode("utf-8"))


class AuthManager:
    """Manages multi-user password + session-token auth system."""

    def __init__(self, auth_path: str = DEFAULT_AUTH_PATH):
        self.auth_path = auth_path
        self._sessions_path = os.path.join(os.path.dirname(auth_path), "sessions.json")
        self._config: Dict[str, Any] = {}
        # Sessions are in-memory only and never expire: a login is valid for
        # the lifetime of the process, and a restart logs everyone out. This
        # is intentional — the process boundary *is* the session boundary.
        self._sessions: Dict[str, Dict[str, Any]] = {}  # token -> {username, created}
        # Guards mutations of self._sessions.
        # Validate/create/revoke run concurrently from the FastAPI threadpool.
        self._sessions_lock = threading.RLock()
        # Guards all mutations of self._config and the on-disk auth.json so
        # concurrent create/delete/rename/privilege operations don't interleave
        # and corrupt the user database.
        self._config_lock = threading.Lock()
        # Guards the first-run setup check-and-write so concurrent requests
        # cannot both observe is_configured==False and both create admin accounts.
        self._setup_lock = threading.Lock()
        self._load()
        self._cleanup_legacy_sessions_file()
        self._migrate_single_user()
        self._migrate_legacy_admin_role()

    def _load(self):
        try:
            if os.path.exists(self.auth_path):
                with open(self.auth_path, "r", encoding="utf-8") as f:
                    self._config = json.load(f)
                # Normalize all stored usernames to lowercase so they match
                # the .strip().lower() applied at login/verify time. Fixes
                # "Invalid credentials" when auth.json was written with
                # mixed-case keys (e.g. via manual edit or a future migration).
                if "users" in self._config:
                    self._config["users"] = {
                        k.strip().lower(): v for k, v in self._config["users"].items()
                    }
                logger.info("Auth config loaded")
            else:
                self._config = {}
                logger.info("No auth config found — first-run setup required")
        except Exception as e:
            logger.error(f"Failed to load auth config: {e}")
            self._config = {}

    def _cleanup_legacy_sessions_file(self):
        """Remove the old persisted session store; sessions are in-memory now."""
        try:
            if os.path.exists(self._sessions_path):
                os.remove(self._sessions_path)
                logger.info("Removed legacy sessions.json — sessions are in-memory only")
        except Exception as e:
            logger.warning(f"Failed to remove legacy sessions file: {e}")

    def _migrate_single_user(self):
        """Migrate old single-user format to multi-user format."""
        if "password_hash" in self._config and "users" not in self._config:
            old_user = self._config.get("username", "admin")
            old_hash = self._config["password_hash"]
            self._config = {
                "users": {
                    old_user: {
                        "password_hash": old_hash,
                        "created": time.time(),
                        "is_admin": True,
                    }
                }
            }
            self._save()
            logger.info(f"Migrated single-user auth to multi-user (admin: {old_user})")

    def _migrate_legacy_admin_role(self):
        """Normalize setup.py's old role='admin' marker to is_admin=True."""
        changed = False
        for username, user in self.users.items():
            if user.get("role") == "admin" and "is_admin" not in user:
                user["is_admin"] = True
                changed = True
                logger.info(f"Migrated legacy admin role for '{username}'")
        if changed:
            self._save()

    def _save(self):
        _atomic_write_json(self.auth_path, self._config, indent=2)

    @property
    def users(self) -> Dict[str, Any]:
        return self._config.get("users", {})

    @property
    def signup_enabled(self) -> bool:
        return self._config.get("signup_enabled", False)

    @signup_enabled.setter
    def signup_enabled(self, value: bool):
        with self._config_lock:
            self._config["signup_enabled"] = value
            self._save()

    @property
    def is_configured(self) -> bool:
        return len(self.users) > 0

    # ------------------------------------------------------------------
    # Account management
    # ------------------------------------------------------------------

    def setup(self, username: str, password: str) -> bool:
        """First-run admin setup. Only works if no users exist."""
        with self._setup_lock:
            if self.is_configured:
                return False
            return self.create_user(username, password, is_admin=True)

    def create_user(
        self,
        username: str,
        password: str,
        is_admin: bool = False,
        display_name: Optional[str] = None,
    ) -> bool:
        """Create a new user account."""
        username = username.strip().lower()
        if not username:
            return False
        if username in RESERVED_USERNAMES:
            logger.warning("Refused to create reserved username '%s'", username)
            return False
        with self._config_lock:
            if username in self.users:
                return False
            if "users" not in self._config:
                self._config["users"] = {}
            record = {
                "password_hash": _hash_password(password),
                "created": time.time(),
                "is_admin": is_admin,
                "privileges": dict(ADMIN_PRIVILEGES if is_admin else DEFAULT_PRIVILEGES),
            }
            display_name = (display_name or "").strip()
            if display_name:
                record["display_name"] = display_name[:100]
            self._config["users"][username] = record
            self._save()
        logger.info(f"Created user '{username}' (admin={is_admin})")
        return True

    def get_display_name(self, username: str) -> Optional[str]:
        """Return the user's display name, or None if unset."""
        return self.users.get((username or "").strip().lower(), {}).get("display_name") or None

    def set_display_name(self, username: str, display_name: str) -> bool:
        """Set (or clear, with an empty string) a user's display name."""
        username = (username or "").strip().lower()
        display_name = (display_name or "").strip()[:100]
        with self._config_lock:
            if username not in self.users:
                return False
            if display_name:
                self._config["users"][username]["display_name"] = display_name
            else:
                self._config["users"][username].pop("display_name", None)
            self._save()
        return True

    def delete_user(self, username: str, requesting_user: str) -> bool:
        """Delete a user. Only admins can delete, and can't delete themselves.

        SECURITY: also revoke every active session token belonging to this
        user so any open browser tab they have gets kicked back to /login
        on the next request. Without this the user kept full access until
        the next process restart.
        """
        username = username.strip().lower()
        with self._config_lock:
            if username not in self.users:
                return False
            if username == requesting_user:
                return False
            if not self.users.get(requesting_user, {}).get("is_admin"):
                return False
            del self._config["users"][username]
            self._save()
        # Purge all sessions belonging to this user. validate_token doesn't
        # cross-check `self.users`, so without this step a deleted user's
        # cookie keeps authenticating.
        revoked = 0
        with self._sessions_lock:
            to_drop = [
                tok
                for tok, sess in self._sessions.items()
                if (sess or {}).get("username") == username
            ]
            for tok in to_drop:
                self._sessions.pop(tok, None)
                revoked += 1
        # Also revoke API bearer tokens owned by this user. The bearer auth
        # path authenticates straight against ApiToken rows and never
        # re-checks that the owner still exists, so leaving the rows behind
        # would let a deleted user keep full API access indefinitely.
        try:
            from core.database import ApiToken, get_db_session

            with get_db_session() as db:
                removed = db.query(ApiToken).filter(ApiToken.owner == username).delete()
            if removed:
                logger.info(f"Revoked {removed} API token(s) owned by deleted user '{username}'")
        except Exception:
            logger.warning(f"Failed to revoke API tokens for deleted user '{username}'")
        # What the assistant remembered about this person goes with them.
        try:
            from src.user_memory import remove_all as remove_user_memories

            remove_user_memories(username)
        except Exception:
            logger.warning(f"Failed to remove memories of deleted user '{username}'")
        logger.info(
            f"Deleted user '{username}' (by {requesting_user}); revoked {revoked} active session(s)"
        )
        return True

    def rename_user(self, old_username: str, new_username: str, requesting_user: str) -> bool:
        """Rename a user in auth config and active sessions. Admin only."""
        old_username = old_username.strip().lower()
        new_username = new_username.strip().lower()
        requesting_user = (requesting_user or "").strip().lower()
        if not old_username or not new_username:
            return False
        if new_username in RESERVED_USERNAMES:
            logger.warning(
                "Refused to rename '%s' into reserved username '%s'", old_username, new_username
            )
            return False
        with self._config_lock:
            if old_username not in self.users:
                return False
            if new_username in self.users:
                return False
            if not self.users.get(requesting_user, {}).get("is_admin"):
                return False
            self._config.setdefault("users", {})[new_username] = self._config["users"].pop(
                old_username
            )
            self._save()

        renamed_sessions = 0
        with self._sessions_lock:
            for sess in self._sessions.values():
                sess_user = str((sess or {}).get("username") or "").strip().lower()
                if sess_user == old_username:
                    sess["username"] = new_username
                    renamed_sessions += 1
        logger.info(
            "Renamed user '%s' -> '%s' (by %s); updated %d active session(s)",
            old_username,
            new_username,
            requesting_user,
            renamed_sessions,
        )
        return True

    def is_admin(self, username: str) -> bool:
        return self.users.get(username, {}).get("is_admin", False)

    def list_users(self) -> List[Dict[str, Any]]:
        return [
            {
                "username": u,
                "display_name": d.get("display_name") or None,
                "is_admin": d.get("is_admin", False),
                "privileges": self.get_privileges(u),
            }
            for u, d in self.users.items()
        ]

    def get_privileges(self, username: str) -> Dict[str, Any]:
        """Get privileges for a user. Admins get all privileges."""
        user = self.users.get(username, {})
        if user.get("is_admin"):
            return dict(ADMIN_PRIVILEGES)
        # Merge stored privileges with defaults (in case new privileges were added)
        stored = user.get("privileges", {})
        return {**DEFAULT_PRIVILEGES, **stored}

    def set_privileges(self, username: str, privileges: Dict[str, Any]) -> bool:
        """Update privileges for a user. Can't modify admin privileges."""
        username = username.strip().lower()
        with self._config_lock:
            if username not in self.users:
                return False
            if self.users[username].get("is_admin"):
                return False  # admins always have full access
            # Only allow known privilege keys
            current = self.get_privileges(username)
            for k, v in privileges.items():
                if k in DEFAULT_PRIVILEGES:
                    current[k] = v
            self._config["users"][username]["privileges"] = current
            self._save()
        logger.info(f"Updated privileges for '{username}': {current}")
        return True

    def set_admin(self, username: str, make_admin: bool, requesting_user: str) -> Tuple[bool, str]:
        """Promote a user to admin or demote an admin back to a regular user.

        Returns (ok, reason). Only admins may call this. Guards:
          * can't change your own admin status (mirrors delete_user's self-guard
            and avoids an admin accidentally locking themselves out)
          * can't demote the last remaining admin (would lock everyone out of
            the admin panel with no way back)
        On demote the user's privileges are reset to the default set, since
        get_privileges only synthesizes ADMIN_PRIVILEGES while is_admin is true.
        """
        username = (username or "").strip().lower()
        requesting_user = (requesting_user or "").strip().lower()
        with self._config_lock:
            if username not in self.users:
                return False, "User not found"
            if not self.users.get(requesting_user, {}).get("is_admin"):
                return False, "Admin only"
            if username == requesting_user:
                return False, "Cannot change your own admin status"
            currently_admin = bool(self.users[username].get("is_admin"))
            if currently_admin == make_admin:
                return True, "No change"
            if not make_admin:
                admin_count = sum(1 for d in self.users.values() if d.get("is_admin"))
                if admin_count <= 1:
                    return False, "Cannot demote the last admin"
            self._config["users"][username]["is_admin"] = make_admin
            self._config["users"][username]["privileges"] = dict(
                ADMIN_PRIVILEGES if make_admin else DEFAULT_PRIVILEGES
            )
            self._save()
        logger.info(
            "%s user '%s' (by %s)",
            "Promoted" if make_admin else "Demoted",
            username,
            requesting_user,
        )
        return True, "ok"

    def admin_set_password(self, username: str, new_password: str) -> bool:
        """Set a user's password without knowing the current one (admin reset).

        The route enforces the admin check; this only validates the target
        exists. Session revocation is the caller's job (it knows which token,
        if any, to preserve).
        """
        username = (username or "").strip().lower()
        with self._config_lock:
            if username not in self.users:
                return False
            self._config["users"][username]["password_hash"] = _hash_password(new_password)
            self._save()
        logger.info(f"Password reset for '{username}' (admin action)")
        return True

    def change_password(self, username: str, current_password: str, new_password: str) -> bool:
        username = username.strip().lower()
        if username not in self.users:
            return False
        if not _verify_password(current_password, self.users[username]["password_hash"]):
            return False
        with self._config_lock:
            self._config["users"][username]["password_hash"] = _hash_password(new_password)
            self._save()
        return True

    # ------------------------------------------------------------------
    # TOTP two-factor authentication
    # ------------------------------------------------------------------

    def totp_enabled(self, username: str) -> bool:
        """Check if 2FA is enabled for a user."""
        user = self.users.get(username.strip().lower(), {})
        return bool(user.get("totp_enabled"))

    def totp_generate_secret(self, username: str) -> Optional[str]:
        """Generate a new TOTP secret for a user. Returns the secret (not yet enabled)."""
        username = username.strip().lower()
        if username not in self.users:
            return None
        secret = pyotp.random_base32()
        with self._config_lock:
            self._config["users"][username]["totp_secret_pending"] = secret
            self._save()
        return secret

    def totp_get_provisioning_uri(self, username: str, secret: str) -> str:
        """Get the otpauth:// URI for QR code generation."""
        totp = pyotp.TOTP(secret)
        return totp.provisioning_uri(name=username, issuer_name="Talos")

    def totp_confirm_enable(self, username: str, code: str) -> bool:
        """Verify a TOTP code against the pending secret, then enable 2FA."""
        username = username.strip().lower()
        user = self.users.get(username, {})
        secret = user.get("totp_secret_pending")
        if not secret:
            return False
        totp = pyotp.TOTP(secret)
        if not totp.verify(code, valid_window=1):
            return False
        # Enable 2FA
        with self._config_lock:
            self._config["users"][username]["totp_secret"] = secret
            self._config["users"][username]["totp_enabled"] = True
            self._config["users"][username].pop("totp_secret_pending", None)
            # Generate backup codes
            backup = [secrets.token_hex(4) for _ in range(8)]
            self._config["users"][username]["totp_backup_codes"] = backup
            self._save()
        logger.info(f"2FA enabled for '{username}'")
        return True

    def totp_verify(self, username: str, code: str) -> bool:
        """Verify a TOTP code for login."""
        username = username.strip().lower()
        user = self.users.get(username, {})
        if not user.get("totp_enabled"):
            return True  # 2FA not enabled, always pass
        secret = user.get("totp_secret")
        if not secret:
            # 2FA is enabled but no secret is stored (corrupt/partially-written
            # auth.json). Fail closed — returning True here bypassed the second
            # factor entirely.
            return False
        # Check backup codes first
        backup = user.get("totp_backup_codes", [])
        if code in backup:
            with self._config_lock:
                backup.remove(code)
                self._config["users"][username]["totp_backup_codes"] = backup
                self._save()
            logger.info(f"Backup code used for '{username}' ({len(backup)} remaining)")
            return True
        totp = pyotp.TOTP(secret)
        return totp.verify(code, valid_window=1)

    def totp_disable(self, username: str, password: str) -> bool:
        """Disable 2FA for a user. Requires password confirmation."""
        username = username.strip().lower()
        if not self.verify_password(username, password):
            return False
        with self._config_lock:
            self._config["users"][username].pop("totp_secret", None)
            self._config["users"][username].pop("totp_secret_pending", None)
            self._config["users"][username].pop("totp_backup_codes", None)
            self._config["users"][username]["totp_enabled"] = False
            self._save()
        logger.info(f"2FA disabled for '{username}'")
        return True

    # ------------------------------------------------------------------
    # Login / logout / session tokens
    # ------------------------------------------------------------------

    def verify_password(self, username: str, password: str) -> bool:
        username = username.strip().lower()
        if username not in self.users:
            return False
        return _verify_password(password, self.users[username]["password_hash"])

    def is_main_admin(self, username: Optional[str]) -> bool:
        return bool(
            username
            and os.getenv("AUTH_ENABLED", "true").lower() == "true"
            and username == os.getenv("TALOS_ADMIN_USER", "admin").strip().lower()
            and self.is_admin(username)
        )

    def device_key(self, token: Optional[str]):
        """Only the live primary administrator session can use its unlocked key."""
        with self._sessions_lock:
            if not self.is_main_admin(self.get_username_for_token(token)):
                return None
            return self._sessions[token].get("device_key")

    def create_session(self, username: str, password: str) -> Optional[str]:
        """Verify credentials and return a session token, or None."""
        username = username.strip().lower()
        if not self.verify_password(username, password):
            return None
        session = {"username": username, "created": time.time()}
        key_path = os.getenv("DEVICE_ADMIN_KEY")
        if key_path and self.is_main_admin(username):
            import asyncssh

            try:
                # The password is never retained or forwarded to the SSH server.
                session["device_key"] = asyncssh.read_private_key(key_path, passphrase=password)
            except (OSError, ValueError, asyncssh.Error) as exc:
                # A misconfigured device must not prevent normal Talos login.
                logger.warning("Device key could not be unlocked: %s", type(exc).__name__)
        token = secrets.token_hex(32)
        with self._sessions_lock:
            self._sessions[token] = session
        return token

    def validate_token(self, token: Optional[str]) -> bool:
        return self.get_username_for_token(token) is not None

    def get_username_for_token(self, token: Optional[str]) -> Optional[str]:
        """Return the username associated with a valid token."""
        if not token:
            return None
        with self._sessions_lock:
            session = self._sessions.get(token)
            if session is None:
                return None
            _u = session["username"]
            # SECURITY: if the user record has since been removed (admin
            # deleted them while their cookie was still valid), drop the
            # session so the next request kicks them out instead of
            # silently authenticating against a non-existent account.
            if _u not in self.users:
                self._sessions.pop(token, None)
                return None
            return _u

    def revoke_token(self, token: str):
        with self._sessions_lock:
            self._sessions.pop(token, None)

    def revoke_user_sessions(self, username: str, except_token: Optional[str] = None) -> int:
        """Revoke active browser sessions for a user, optionally preserving one."""
        username = username.strip().lower()
        revoked = 0
        with self._sessions_lock:
            to_drop = [
                token
                for token, session in self._sessions.items()
                if token != except_token and (session or {}).get("username") == username
            ]
            for token in to_drop:
                self._sessions.pop(token, None)
                revoked += 1
        return revoked

    def status(self, token: Optional[str]) -> Dict[str, Any]:
        username = self.get_username_for_token(token)
        authenticated = username is not None
        result = {
            "configured": self.is_configured,
            "authenticated": authenticated,
            "username": username,
            "display_name": self.get_display_name(username) if username else None,
            "is_admin": self.is_admin(username) if username else False,
            "is_main_admin": self.is_main_admin(username),
        }
        if authenticated:
            result["privileges"] = self.get_privileges(username)
        return result
