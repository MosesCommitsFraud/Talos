"""Number check (src/number_check.py): figures of an answer are traced to the
tool results first; only untraced ones get a formula from the model, which
Talos evaluates itself."""

import json

import pytest

from src import number_check as nc

RESULTS = [
    {
        "tool": "query_sql",
        "exit_code": 0,
        "output": "kunde | umsatz\nAmazon | 1.234.567,89\nOtto | 512340.10\nGesamt | 2185000",
    },
    {"tool": "render_widget", "exit_code": 0, "output": "Chart mit 99 Punkten"},
]


def test_numbers_found_in_the_results_count_as_traced():
    answer = "Amazon liegt bei 1,23 Mio. €, Otto bei 512.340 €, gesamt 2.185.000 € im Jahr 2025."
    assert nc.untraced_numbers(answer, nc.results_text(RESULTS)) == []


def test_derived_figures_are_untraced():
    answer = "Amazon macht 58 % des Umsatzes und ist fast 2,4-mal so groß wie Otto."
    assert nc.untraced_numbers(answer, nc.results_text(RESULTS)) == ["58", "fast 2,4-mal"]


def test_display_tools_do_not_vouch_for_numbers():
    assert "99" not in nc.results_text(RESULTS)


def test_evaluate_is_plain_arithmetic_only():
    assert nc.evaluate("(5600-3200)/3200*100") == pytest.approx(75.0)
    assert nc.evaluate("1234567,89/2185000") == pytest.approx(0.565, abs=1e-3)
    assert nc.evaluate("__import__('os')") is None
    assert nc.evaluate("2**10") is None
    assert nc.evaluate("1/0") is None


def test_judge_flags_what_the_formula_contradicts():
    known = {1234567.89, 2185000.0, 512340.1}
    answer = "Amazon macht 58 % des Umsatzes und ist fast dreimal so groß wie Otto. Rest 4 %."
    checks = [
        {"figure": "58 %", "value": 58, "formula": "1234567.89/2185000*100"},  # 56.5: wrong
        {"figure": "fast dreimal", "value": 3, "formula": "1234567.89/512340.1"},  # 2.41: wrong
        {"figure": "4 %", "value": 4, "formula": "7*9"},  # operands not in data: ignored
        {"figure": "erfunden", "value": 1, "formula": "1"},  # not in the answer: ignored
    ]
    wrong = nc.judge(checks, answer, known)
    assert [w["figure"] for w in wrong] == ["58 %", "fast dreimal"]
    assert wrong[0]["actual"] == pytest.approx(56.5, abs=0.1)


def test_rounding_as_written_is_not_wrong():
    known = {1234567.89, 2185000.0}
    checks = [{"figure": "56,5 %", "value": "56,5", "formula": "1234567.89/2185000*100"}]
    assert nc.judge(checks, "Anteil 56,5 % am Umsatz.", known) == []


@pytest.fixture
def model(monkeypatch):
    calls = []
    reply = {"checks": []}

    def fake(url, m, messages, **kw):
        calls.append(messages[1]["content"])
        return json.dumps(reply)

    monkeypatch.setattr("src.llm_core.llm_call", fake)
    return calls, reply


def test_all_traced_means_no_model_call(model):
    calls, _ = model
    v = nc.check_numbers("q", "Otto: 512.340 €.", RESULTS, endpoint=("u", "m", None))
    assert v["passed"] and v["verdict"] == "traced" and calls == []


def test_note_names_the_value_the_data_gives(model, monkeypatch):
    calls, reply = model
    reply["checks"] = [{"figure": "58 %", "value": 58, "formula": "1234567.89/2185000*100"}]
    note = nc.number_note(
        {"number_gate": "on"},
        "Wie hoch ist der Anteil von Amazon?",
        "Amazon macht 58 % des Umsatzes, das ist der größte Anteil.",
        RESULTS,
        endpoint=("u", "m", None),
    )
    assert len(calls) == 1
    assert "„58 %“ (laut Daten 56,5)" in note and note.startswith("\n\n> ⚠️ Bitte prüfen")


def test_off_and_failures_never_add_a_note(model, monkeypatch):
    answer = "Amazon macht 58 % des Umsatzes."
    assert nc.number_note({"number_gate": "off"}, "q", answer, RESULTS) == ""

    def boom(*a, **k):
        raise RuntimeError("down")

    monkeypatch.setattr("src.llm_core.llm_call", boom)
    assert (
        nc.number_note({"number_gate": "on"}, "q", answer, RESULTS, endpoint=("u", "m", None)) == ""
    )


def test_factors_in_words_are_checked_too():
    answer = "Amazon ist fast dreimal so groß wie Otto, Gesamt 2.185.000 €."
    assert nc.untraced_numbers(answer, nc.results_text(RESULTS)) == ["fast dreimal"]
    known = {1234567.89, 512340.1, 2185000.0}
    wrong = nc.judge(
        [{"figure": "fast dreimal", "value": 3, "formula": "1234567.89/512340.1"}], answer, known
    )
    assert wrong and wrong[0]["actual"] == pytest.approx(2.41, abs=0.01)
    # A hedge with a fair value passes.
    fair = "Amazon ist knapp 2,5-fach so groß wie Otto."
    assert (
        nc.judge(
            [{"figure": "knapp 2,5-fach", "value": 2.5, "formula": "1234567.89/512340.1"}],
            fair,
            known,
        )
        == []
    )
