"""Monitoring: metrics parsing, rates, in-flight calls, Docker log decoding, routes."""

import asyncio
import contextvars
import struct

import pytest
from fastapi import HTTPException

from src.monitoring import docker_logs, inflight, vllm_stats
from src.monitoring.collector import server_root
from src.monitoring.prom_text import MetricSet, parse

SCRAPE = """
# HELP vllm:num_requests_running Number of requests in model execution batches.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine="0",model_name="qwen-main"} 2.0
vllm:num_requests_waiting{engine="0",model_name="qwen-main"} 1.0
vllm:kv_cache_usage_perc{engine="0",model_name="qwen-main"} 0.25
vllm:generation_tokens_total{engine="0",model_name="qwen-main"} 1000.0
vllm:prompt_tokens_total{engine="0",model_name="qwen-main"} 5000.0
vllm:prefix_cache_queries_total{engine="0",model_name="qwen-main"} 5000.0
vllm:prefix_cache_hits_total{engine="0",model_name="qwen-main"} 4000.0
vllm:request_success_total{engine="0",finished_reason="stop",model_name="qwen-main"} 10.0
vllm:request_success_total{engine="0",finished_reason="error",model_name="qwen-main"} 1.0
vllm:time_to_first_token_seconds_sum{engine="0",model_name="qwen-main"} 5.0
vllm:time_to_first_token_seconds_count{engine="0",model_name="qwen-main"} 10.0
vllm:engine_sleep_state{engine="0",model_name="qwen-main",sleep_state="awake"} 1.0
vllm:engine_sleep_state{engine="0",model_name="qwen-main",sleep_state="discard_all"} 0.0
vllm:cache_config_info{block_size="16",kv_cache_size_tokens="368003",enable_prefix_caching="True"} 1.0
weird{msg="a \\"quoted\\" , value"} NaN
"""


def _later(scale_tokens=1.0, extra_done=0.0):
    return (
        SCRAPE.replace("1000.0", str(1000 + 200 * scale_tokens))
        .replace(" 5000.0\nvllm:prefix", " 5400.0\nvllm:prefix")
        .replace(
            'finished_reason="stop",model_name="qwen-main"} 10.0',
            f'finished_reason="stop",model_name="qwen-main"}} {10 + extra_done}',
        )
    )


def test_parse_reads_labels_values_and_escapes():
    rows = parse(SCRAPE)
    names = [r[0] for r in rows]
    assert "vllm:num_requests_running" in names
    weird = [r for r in rows if r[0] == "weird"][0]
    assert dict(weird[1])["msg"] == 'a "quoted" , value'
    ms = MetricSet(rows)
    assert ms.total("vllm:request_success_total") == 11.0
    assert ms.by_label("vllm:request_success_total", "finished_reason") == {
        "stop": 10.0,
        "error": 1.0,
    }


def test_read_raw_gauges_and_config():
    raw = vllm_stats.read_raw(MetricSet(parse(SCRAPE)))
    assert raw["model_name"] == "qwen-main"
    assert raw["running"] == 2.0 and raw["waiting"] == 1.0 and raw["kv_usage"] == 0.25
    assert raw["sleep_state"] == "awake"
    assert raw["kv_cache_tokens"] == 368003
    totals = vllm_stats.totals(raw)
    assert totals["requests"] == 11.0
    assert totals["cache_hit_rate"] == pytest.approx(0.8)
    assert totals["ttft_avg"] == pytest.approx(0.5)


def test_derive_rates_between_scrapes():
    a = vllm_stats.read_raw(MetricSet(parse(SCRAPE)))
    b = vllm_stats.read_raw(MetricSet(parse(_later(extra_done=2))))
    point = vllm_stats.derive(b, a, 2.0)
    assert point["gen_tps"] == pytest.approx(100.0)
    assert point["prompt_tps"] == pytest.approx(200.0)
    assert point["req_per_min"] == pytest.approx(60.0)
    assert point["errors"] == 0


def test_derive_skips_rates_after_a_restart():
    a = vllm_stats.read_raw(MetricSet(parse(_later(scale_tokens=50, extra_done=5))))
    b = vllm_stats.read_raw(MetricSet(parse(SCRAPE)))
    point = vllm_stats.derive(b, a, 2.0)
    assert point["gen_tps"] is None
    assert point["req_per_min"] is None
    assert point["running"] == 2.0  # gauges stay


def test_server_root():
    assert server_root("http://host.docker.internal:8000/v1") == "http://host.docker.internal:8000"
    assert server_root("https://x:1/v1/embeddings") == "https://x:1"
    assert server_root("not a url") is None


# ── in-flight calls ───────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _clean_inflight():
    inflight._reset_for_tests()
    yield
    inflight._reset_for_tests()


def test_inflight_tracks_user_and_finishes():
    def run():
        inflight.set_request("anna", "s1")
        with inflight.track("http://h:8000/v1", "qwen-main", "stream") as call:
            assert inflight.active()[0]["owner"] == "anna"
            assert inflight.active()[0]["phase"] == "waiting"
            call.output("hello")
            row = inflight.active()[0]
            assert row["phase"] == "generating" and row["chars"] == 5
            assert row["endpoint"] == "h:8000"

    contextvars.copy_context().run(run)
    assert inflight.active() == []
    recent = inflight.recent()
    assert recent[0]["owner"] == "anna" and recent[0]["status"] == "done"
    users = inflight.by_user()
    assert users[0]["user"] == "anna" and users[0]["finished"] == 1


def test_inflight_incognito_hides_user_and_session():
    def run():
        inflight.set_request("bob", "secret-session", incognito=True)
        with inflight.track("http://h:8000", "m", "call"):
            row = inflight.active()[0]
            assert row["owner"] is None and row["session_id"] is None and row["anonymous"]

    contextvars.copy_context().run(run)
    assert inflight.by_user()[0]["user"] == "(inkognito)"


def test_inflight_without_request_is_system_and_errors_count():
    def run():
        with pytest.raises(RuntimeError):
            with inflight.track("http://h:8000", "m", "call"):
                raise RuntimeError("boom")

    contextvars.copy_context().run(run)
    row = inflight.recent()[0]
    assert row["owner"] is None and row["purpose"] == "system" and row["status"] == "error"
    assert inflight.by_user()[0]["user"] == "(system)"


def test_detached_task_inherits_the_user():
    async def main():
        inflight.set_request("carla", "s2")

        async def worker():
            with inflight.track("http://h:8000", "m", "call"):
                return inflight.active()[0]["owner"]

        return await asyncio.create_task(worker())

    assert asyncio.run(main()) == "carla"


def test_stream_llm_wrapper_counts_deltas(monkeypatch):
    from src import llm_core

    async def fake_impl(url, model, *args, **kwargs):
        yield 'data: {"type": "tool_call_delta", "index": 0}\n\n'
        yield llm_core._stream_delta_event("abc")
        yield llm_core._stream_delta_event("de", thinking=True)
        yield 'data: {"type": "usage", "usage": {}}\n\n'

    monkeypatch.setattr(llm_core, "_stream_llm_impl", fake_impl)

    async def main():
        out = []
        async for chunk in llm_core.stream_llm("http://h:8000/v1", "m", []):
            out.append(chunk)
            if len(out) == 1:
                assert inflight.active()[0]["phase"] == "generating"
        return out

    assert len(asyncio.run(main())) == 4
    assert inflight.recent()[0]["chars"] == 5


# ── Docker logs ───────────────────────────────────────────────────────────


def _frame(stream, text):
    data = text.encode()
    return bytes([stream, 0, 0, 0]) + struct.pack(">I", len(data)) + data


def test_demux_multiplexed_and_plain():
    raw = _frame(1, "2026-12-04T10:00:00.123Z INFO hi\n") + _frame(
        2, "2026-12-04T10:00:01Z \x1b[31mERR\x1b[0m x\n"
    )
    rows = docker_logs.split_lines(docker_logs.demux(raw))
    assert rows == [
        {"ts": "2026-12-04T10:00:00.123Z", "text": "INFO hi"},
        {"ts": "2026-12-04T10:00:01Z", "text": "ERR x"},
    ]
    assert docker_logs.demux(b"plain tty output\n") == "plain tty output\n"


def test_progress_bar_keeps_last_state():
    rows = docker_logs.split_lines("Loading 10%\rLoading 50%\rLoading 100%\n")
    assert rows == [{"ts": "", "text": "Loading 100%"}]


def test_read_logs_rejects_odd_container_names(monkeypatch):
    monkeypatch.setenv("DOCKER_API_URL", "http://proxy:2375")
    monkeypatch.setattr("src.settings.get_setting", lambda k, d=None: "")
    with pytest.raises(ValueError):
        asyncio.run(docker_logs.read_logs("../../containers/x/json"))


# ── routes ────────────────────────────────────────────────────────────────


def test_every_monitoring_route_needs_an_admin(monkeypatch):
    from routes import monitoring_routes

    def deny(_request):
        raise HTTPException(403, "Admin only")

    monkeypatch.setattr(monitoring_routes, "require_admin", deny)
    router = monitoring_routes.setup_monitoring_routes()
    calls = {
        "/api/admin/monitoring/live": {},
        "/api/admin/monitoring/refresh": {},
        "/api/admin/monitoring/history": {"range": "1h"},
        "/api/admin/monitoring/containers": {},
        "/api/admin/monitoring/logs/{container}": {"container": "vllm-llm"},
    }
    by_path = {r.path: r.endpoint for r in router.routes if hasattr(r, "endpoint")}
    assert set(by_path) == set(calls)
    for path, kwargs in calls.items():
        with pytest.raises(HTTPException) as exc:
            asyncio.run(by_path[path](object(), **kwargs))
        assert exc.value.status_code == 403
