"""Naming a database in the message is enough to direct it there."""

import pytest

from src.sql_target import database_note, named_databases, user_texts
from src.turn_context import USER_QUESTION_MARKER, turn_context_message

NAMES = ["ERP_Prod", "CRM", "ERP Archiv"]


@pytest.mark.parametrize(
    "text,expected",
    [
        ("Umsatz 2025 im CRM?", ["CRM"]),
        ("@crm offene Anfragen", ["CRM"]),
        ("in der CRM-Datenbank", ["CRM"]),
        ("aus erp prod bitte", ["ERP_Prod"]),
        ("was liegt im ERP Archiv", ["ERP Archiv"]),
        ("was liegt im Archiv", ["ERP Archiv"]),
        ("vergleiche CRM mit ERP_Prod", ["ERP_Prod", "CRM"]),
        ("im ERP", []),  # two have that word
        ("läuft das in prod?", []),  # says nothing about which one
        ("Wie scribbelt man?", []),
        ("", []),
    ],
)
def test_names_in_the_message(text, expected):
    assert named_databases(text, NAMES) == expected


def user(text):
    return {"role": "user", "content": text}


def test_the_named_one_is_the_target():
    note, current = database_note([user("Umsatz im CRM")], NAMES, last_used="ERP_Prod")
    assert current == "CRM" and '"database": "CRM"' in note


def test_follow_ups_stay_with_it_also_after_a_restart():
    history = [
        user("Umsatz im CRM"),
        {"role": "assistant", "content": "ERP_Prod"},
        user("und 2024?"),
    ]
    assert database_note(history, NAMES)[1] == "CRM"
    assert database_note(history, NAMES, last_used="ERP_Prod")[1] == "ERP_Prod"
    assert database_note(history, NAMES, last_used="gone")[1] == "CRM"


def test_without_a_name_the_model_picks():
    note, current = database_note([user("Umsatz 2025")], NAMES)
    assert current == "" and "ERP_Prod, CRM, ERP Archiv" in note


def test_one_database_needs_no_note():
    assert database_note([user("CRM")], ["CRM"]) == ("", "")


def test_only_the_users_own_words_count():
    messages = [
        user(f"doc about CRM\n\n{USER_QUESTION_MARKER}Umsatz?"),
        turn_context_message("CRM"),
        {"role": "user", "content": [{"type": "text", "text": "Und jetzt?"}]},
    ]
    assert user_texts(messages) == ["Und jetzt?", "Umsatz?"]
    assert database_note(messages, NAMES)[1] == ""
