"""Which of several connected databases a chat is about, read from what the user writes.

Naming one ("Umsatz 2025 im ERP") is the whole interface: there is nothing to
switch in the composer. The result steers and does not lock: the model is told
which database is meant, and calls without `database` go there, but it can still
reach the others when the question needs them.
"""

import re
from typing import Dict, List

from src.turn_context import TURN_CONTEXT_SOURCE, USER_QUESTION_MARKER

_WORD = re.compile(r"[^\W_]+")

# Parts of a connection name that say nothing about which database it is.
_GENERIC = set(
    "db database datenbank sql mssql mysql mariadb postgres postgresql sqlite server "
    "prod produktion production test dev live demo main default neu new alt old copy kopie "
    "data daten read readonly dbo the der die das und and von für for".split()
)


def _words(text: str) -> List[str]:
    return _WORD.findall((text or "").casefold())


def named_databases(text: str, names: List[str]) -> List[str]:
    """The databases ``text`` names, in the order of ``names``.

    A full name counts in any spelling of its separators (``ERP_Prod``, "ERP
    Prod"). So does one word of it that only this database has ("ERP"), unless
    the word is generic.
    """
    words = _words(text)
    parts = {name: _words(name) for name in names}
    found = set()
    taken = [False] * len(words)
    # Longest first, so "ERP Archiv" is not also a mention of "ERP".
    for name in sorted(names, key=lambda n: len(parts[n]), reverse=True):
        size = len(parts[name])
        for i in range(len(words) - size + 1 if size else 0):
            if words[i : i + size] == parts[name] and not any(taken[i : i + size]):
                found.add(name)
                taken[i : i + size] = [True] * size
    rest = {word for word, used in zip(words, taken) if not used}
    for name in names:
        for word in rest.intersection(parts[name]) - _GENERIC:
            if (
                len(word) > 1
                and not word.isdigit()
                and sum(word in other for other in parts.values()) == 1
            ):
                found.add(name)
    return [name for name in names if name in found]


def user_texts(messages: List[Dict]) -> List[str]:
    """What the user wrote, newest first."""
    texts = []
    for msg in reversed(messages):
        if msg.get("role") != "user":
            continue
        if (msg.get("metadata") or {}).get("source") == TURN_CONTEXT_SOURCE:
            continue
        content = msg.get("content") or ""
        if isinstance(content, list):
            content = " ".join(str(b.get("text") or "") for b in content if isinstance(b, dict))
        # Retrieved knowledge comes merged in, ahead of the user's own words.
        texts.append(content.rsplit(USER_QUESTION_MARKER, 1)[-1])
    return texts


def database_note(messages: List[Dict], names: List[str], last_used: str = "") -> tuple[str, str]:
    """(sentence for the database note, database this chat is on or "")."""
    if len(names) < 2:
        return "", ""
    listed = f" Multiple databases are configured: {', '.join(names)}."
    texts = user_texts(messages)
    named = named_databases(texts[0], names) if texts else []
    if len(named) == 1:
        return (
            f"{listed} The user's message names {named[0]}: work with that one, pass "
            f'`"database": "{named[0]}"` in every call, and do not list, search or query the '
            "others or ask which one is meant, unless the question itself needs another.",
            named[0],
        )
    if named:
        return (
            f"{listed} The user's message names {' and '.join(named)}: use these, and pass the "
            "one each call is for as `database`.",
            "",
        )
    current = last_used if last_used in names else ""
    for text in texts[1:] if not current else []:
        earlier = named_databases(text, names)
        if earlier:
            current = earlier[0] if len(earlier) == 1 else ""
            break
    if current:
        return (
            f"{listed} This chat is working with {current}: stay with it, and pass "
            "`database` only to change to another one the question is clearly about.",
            current,
        )
    return (
        f"{listed} Pick the one the question fits and pass it as `database`; without it a "
        f"call goes to {names[0]}. Do not run the same question against several databases "
        "just to see which one has the answer.",
        "",
    )
