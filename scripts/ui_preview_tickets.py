"""Sample tickets for the UI preview (scripts/ui_preview.py): two open ones, one
done, with a chat attached. Kept in memory, so archiving and deleting work until
the server stops."""

from __future__ import annotations

from urllib.parse import parse_qs, urlparse

_PREFIX = "/api/tickets"


def _ticket(ticket_id: str, title: str, body: str, user: str, day: int, chats: list[dict]) -> dict:
    return {
        "id": ticket_id,
        "title": title,
        "body": body,
        "status": "open",
        "created_by": user,
        "created_at": f"2026-12-{day:02d}T09:20:00Z",
        "updated_at": None,
        "resolved_at": None,
        "resolved_by": None,
        "attachments": chats,
    }


_CHAT = {
    "id": "chat-1",
    "session_id": "preview-session",
    "session_name": "Umsatz nach Region",
    "message_count": 2,
    "artifact_count": 0,
    "format_version": 2,
}

_TICKETS = [
    _ticket(
        "t1",
        "Falsche Summe in der Umsatztabelle",
        "Die Summe unter der Tabelle passt nicht zu den Zeilen.\n\nErwartet: 1.240, angezeigt: 1.204.",
        "anna",
        28,
        [_CHAT],
    ),
    _ticket(
        "t2",
        "Export als Word dauert sehr lange",
        "Rund zwei Minuten für vier Seiten.",
        "ben",
        22,
        [],
    ),
    {
        **_ticket("t3", "Bild wird nicht angezeigt", "", "anna", 9, []),
        "status": "archived",
        "resolved_by": "preview",
        "resolved_at": "2026-12-10T08:00:00Z",
    },
]


def _transcript(chat: dict) -> dict:
    return {
        **chat,
        "artifacts": [],
        "transcript": [
            {"role": "user", "content": "Zeig mir den Umsatz nach Region."},
            {
                "role": "assistant",
                "content": "| Region | Umsatz |\n|---|---|\n| Nord | 640 |\n| Süd | 600 |\n\nSumme: **1.204**",
            },
        ],
    }


def handle(method: str, url: str, body: dict | None = None) -> tuple[int, object] | None:
    """Status and answer for a ticket route, or None when the URL is not one."""
    parsed = urlparse(url)
    if parsed.path != _PREFIX and not parsed.path.startswith(_PREFIX + "/"):
        return None
    parts = parsed.path[len(_PREFIX) :].strip("/").split("/")
    if not parts[0]:
        if method == "POST":
            data = body or {}
            chats = [{**_CHAT, "id": f"chat-{sid}"} for sid in data.get("session_ids", [])]
            ticket_id = f"new-{len(_TICKETS)}"
            _TICKETS.insert(
                0,
                _ticket(
                    ticket_id, data.get("title", ""), data.get("body", ""), "preview", 30, chats
                ),
            )
            return 200, {"id": ticket_id}
        status = parse_qs(parsed.query).get("status", ["open"])[0]
        return 200, [
            {
                **{k: v for k, v in t.items() if k != "attachments"},
                "attachment_count": len(t["attachments"]),
            }
            for t in _TICKETS
            if status in ("all", t["status"])
        ]
    ticket = next((t for t in _TICKETS if t["id"] == parts[0]), None)
    if ticket is None:
        return 404, {"detail": "Ticket not found"}
    if len(parts) >= 3 and parts[1] == "attachments":
        chat = next((a for a in ticket["attachments"] if a["id"] == parts[2]), None)
        return (200, _transcript(chat)) if chat else (404, {"detail": "Attachment not found"})
    if method == "PATCH":
        ticket["status"] = (body or {}).get("status", ticket["status"])
        ticket["resolved_by"] = "preview" if ticket["status"] == "archived" else None
    elif method == "DELETE":
        _TICKETS.remove(ticket)
    return 200, ticket
