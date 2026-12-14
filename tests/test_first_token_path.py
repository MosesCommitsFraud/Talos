"""The wait until the first token, by stage (agent_loop._first_token_path)."""

from src.agent_loop import _first_token_path


def test_stages_are_consecutive_and_add_up():
    path = _first_token_path(
        request_at=100.0, entered_at=101.5, ready_at=101.75, sent_at=102.0, first_at=104.0
    )
    assert path == {
        "request_s": 1.5,
        "agent_prep_s": 0.25,
        "turn_prep_s": 0.25,
        "model_s": 2.0,
        "total_s": 4.0,
    }
    parts = path["request_s"] + path["agent_prep_s"] + path["turn_prep_s"] + path["model_s"]
    assert abs(parts - path["total_s"]) < 1e-9


def test_without_a_request_time_it_counts_from_the_loop():
    # Callers other than the chat route (sub-agents, scheduled tasks) pass none.
    path = _first_token_path(None, 10.0, 10.5, None, 12.0)
    assert path["request_s"] == 0.0
    assert path["turn_prep_s"] == 0.0
    assert path["model_s"] == 1.5
    assert path["total_s"] == 2.0
