"""Two calls only count as the same when their complete arguments match, and a
model repeating one call is not interrupted: no reminder is added to its prompt.
The loop-breaker (4 repeats in a row with no text) stays the backstop, so the
test stays below it."""

import json

import pytest

from src import agent_loop, agent_runs
from src.agent_tools import ToolBlock
from src.repeat_guard import call_signature


@pytest.fixture(autouse=True)
def clean_runs():
    agent_runs._RUNS.clear()
    yield
    agent_runs._RUNS.clear()


def test_calls_that_share_a_long_beginning_are_different_calls():
    imports = "import pandas as pd\nimport numpy as np\nfrom pathlib import Path\n" * 3
    assert len(imports) > 120
    a = ToolBlock("python", imports + "print(df.head())")
    b = ToolBlock("python", imports + "print(df.describe())")
    assert call_signature(a) != call_signature(b)
    assert call_signature(a) == call_signature(ToolBlock("python", imports + "print(df.head())"))


# ── the loop ─────────────────────────────────────────────────────────────────


def _same_call_model(monkeypatch, repeats):
    requests = []

    async def fake_stream(candidates, messages, **kwargs):
        requests.append(json.loads(json.dumps(messages, default=str)))
        if len(requests) <= repeats:
            call = {
                "id": f"c{len(requests)}",
                "name": "bash",
                "arguments": json.dumps({"command": "cat status.txt"}),
            }
            yield f"data: {json.dumps({'type': 'tool_calls', 'calls': [call]})}\n\n"
        else:
            yield f"data: {json.dumps({'delta': 'Fertig.'})}\n\n"
        yield "data: [DONE]\n\n"

    async def fake_execute(block, **kwargs):
        return "bash: ok", {"output": "pending", "exit_code": 0}

    monkeypatch.setattr(agent_loop, "stream_llm_with_fallback", fake_stream)
    monkeypatch.setattr(agent_loop, "execute_tool_block", fake_execute)
    monkeypatch.setenv("TALOS_ASSUME_NATIVE_TOOLS", "1")
    return requests


async def test_repeated_calls_run_and_the_prompt_only_grows_by_their_results(monkeypatch):
    requests = _same_call_model(monkeypatch, repeats=4)
    messages = [{"role": "system", "content": "p"}, {"role": "user", "content": "Status?"}]
    chunks = [
        c
        async for c in agent_loop.stream_agent_loop(
            "http://vllm.test:8000/v1", "qwen3-llm", messages, max_rounds=10
        )
    ]

    assert len(requests) == 5
    for earlier, later in zip(requests, requests[1:]):
        # Nothing the server has already seen changes, and each round adds only
        # the model's call and its result: no advice in between.
        assert later[: len(earlier)] == earlier
        assert [m["role"] for m in later[len(earlier) :]] == ["assistant", "tool"]
    outputs = [
        json.loads(c[6:]) for c in chunks if c.startswith("data: {") and '"tool_output"' in c
    ]
    assert len(outputs) == 4
