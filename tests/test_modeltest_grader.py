"""Model test grader (src/modeltest/grader.py), Claude sign-in (claude_auth.py)
and the figures (stats.py). Claude itself is replaced by a fake query()."""

import json
import os
import stat
import sys
import time
from datetime import datetime, timedelta

import claude_agent_sdk
import pytest
from claude_agent_sdk import RateLimitEvent, RateLimitInfo, ResultMessage
from cryptography.fernet import Fernet
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src import secret_storage
from src.modeltest import claude_auth, grader, runner, stats
from src.modeltest.db import ModelTestQuestion, ModelTestResult, ModelTestRun, create_tables

TOKEN = "sk-ant-oat01-" + "a" * 40
GRADE = {
    "loop": "nein",
    "expected_tools_used": "ja",
    "solved": "teilweise",
    "rule_violations": 1,
    "rag_source_found": "n.a.",
    "rag_citations_correct": "n.a.",
    "rag_coverage": "n.a.",
    "completeness": 4,
    "hallucination": "nein",
    "skill_followed": "n.a.",
    "maf_correct": "n.a.",
    "score": 4,
    "note": "Gut. 12 s.",
    "reason": "Weil.",
}


def _result(structured=None, text="", error=None):
    return ResultMessage(
        subtype="success" if not error else "error",
        duration_ms=1,
        duration_api_ms=1,
        is_error=bool(error),
        num_turns=1,
        session_id="x",
        result=text,
        structured_output=structured,
        errors=[error] if error else None,
    )


@pytest.fixture
def token(monkeypatch, tmp_path):
    monkeypatch.setattr(secret_storage, "_fernet", Fernet(Fernet.generate_key()))
    monkeypatch.setattr(claude_auth, "TOKEN_PATH", str(tmp_path / "token.enc"))
    monkeypatch.setattr(claude_auth, "CONFIG_DIR", str(tmp_path / "claude"))
    monkeypatch.setattr(grader, "WORK_DIR", str(tmp_path / "cwd"))
    claude_auth.set_token(TOKEN)


@pytest.fixture
def fake_claude(monkeypatch, token):
    calls = []
    replies = []

    def query(prompt, options):
        calls.append({"prompt": prompt, "options": options})
        reply = replies.pop(0)

        async def gen():
            for message in reply:
                yield message

        return gen()

    monkeypatch.setattr(claude_agent_sdk, "query", query)
    return {"calls": calls, "replies": replies}


@pytest.fixture
def db(monkeypatch):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    create_tables(engine)
    local = sessionmaker(bind=engine)
    monkeypatch.setattr(grader, "SessionLocal", local)
    monkeypatch.setattr(runner, "SessionLocal", local)
    monkeypatch.setattr(grader, "_queue", None)
    monkeypatch.setattr(grader, "_worker", None)
    monkeypatch.setattr(grader, "_queued", set())
    with local() as s:
        s.add(
            ModelTestQuestion(
                id="ALG-13",
                category="ALG",
                prompt="Urlaubsplaner 2027 BW",
                follow_ups=[],
                flags={"db": False},
                attachments=[],
                extra={"Erwarteter Skill": "xlsx"},
                expected_result="Feiertage BW 2027 korrekt",
            )
        )
        s.add(
            ModelTestRun(
                id="r1",
                label="K9",
                endpoint_id="e",
                model="m",
                runs=1,
                question_ids=["ALG-13"],
                options={"grader_enabled": True, "grade_timeout_min": 1, "limit_max_wait_min": 60},
                grader_model="sonnet",
                status="running",
                started_at=datetime(2026, 12, 1),
            )
        )
        s.flush()
        s.add(
            ModelTestResult(
                run_id="r1",
                question_id="ALG-13",
                run_no=1,
                status="answered",
                turns=[
                    {"user": "Urlaubsplaner", "answer": "Fertig", "stop_reason": "rounds_exhausted"}
                ],
                tool_events=[
                    {
                        "turn": 1,
                        "round": 1,
                        "tool": "python",
                        "command": "x",
                        "output": "Traceback",
                        "exit_code": 1,
                    }
                ],
                metrics={"Antwortzeit [s]": 12.5, "Tokens/s": 80},
                notes=["Memory neu: #1 BW"],
            )
        )
        s.commit()
    return local


# ── Talking to Claude ───────────────────────────────────────────────────────


async def test_structured_grade_comes_back(fake_claude):
    fake_claude["replies"].append([_result(structured={"a": 1})])
    out = await grader.ask_claude(
        "p", system="s", model="opus", effort="low", timeout_s=5, schema={"type": "object"}
    )
    assert out == {"a": 1}
    opts = fake_claude["calls"][0]["options"]
    assert opts.tools == [] and opts.env["CLAUDE_CODE_OAUTH_TOKEN"] == TOKEN
    assert opts.output_format == {"type": "json_schema", "schema": {"type": "object"}}
    assert opts.setting_sources == []


async def test_web_check_allows_only_web_tools(fake_claude):
    fake_claude["replies"].append([_result(text="ok")])
    await grader.ask_claude("p", system="s", model="opus", effort="low", timeout_s=5, web=True)
    assert fake_claude["calls"][0]["options"].tools == ["WebSearch", "WebFetch"]


async def test_usage_limit_is_reported_with_reset_time(fake_claude):
    reset = int((datetime.now() + timedelta(hours=1)).timestamp())
    info = RateLimitInfo(status="rejected", resets_at=reset, rate_limit_type="five_hour")
    fake_claude["replies"].append([RateLimitEvent(rate_limit_info=info, uuid="u", session_id="s")])
    with pytest.raises(grader.UsageLimited) as e:
        await grader.ask_claude("p", system="s", model="opus", effort="low", timeout_s=5)
    assert e.value.resets_at is not None and e.value.kind == "five_hour"


async def test_error_result_raises(fake_claude):
    fake_claude["replies"].append([_result(error="kaputt")])
    with pytest.raises(grader.GraderError, match="kaputt"):
        await grader.ask_claude("p", system="s", model="opus", effort="low", timeout_s=5)


async def test_without_token_nothing_is_called(monkeypatch, token):
    claude_auth.clear_token()
    with pytest.raises(grader.GraderError, match="nicht angemeldet"):
        await grader.ask_claude("p", system="s", model="opus", effort="low", timeout_s=5)


# ── Grading ─────────────────────────────────────────────────────────────────


def test_prompt_has_what_the_grade_needs(db):
    with db() as s:
        r = s.query(ModelTestResult).one()
        run = s.get(ModelTestRun, "r1")
        q = s.get(ModelTestQuestion, "ALG-13")
        from src.modeltest import catalog

        text = grader.grading_prompt(catalog.to_dict(q), r, run)
    for part in (
        "Feiertage BW 2027 korrekt",
        "Erwarteter Skill",
        "endete mit rounds_exhausted",
        "FEHLER(exit 1)",
        "Memory neu: #1 BW",
        "Antwortzeit [s]: 12.5",
    ):
        assert part in text


async def test_grade_is_stored(db, fake_claude):
    fake_claude["replies"].append([_result(structured=dict(GRADE))])
    rid = 1
    await grader.grade_result(rid)
    with db() as s:
        r = s.get(ModelTestResult, rid)
    assert r.status == "graded" and r.grade["solved"] == "teilweise" and r.grade_reason == "Weil."
    assert "reason" not in r.grade
    assert fake_claude["calls"][0]["options"].model == "sonnet"


async def test_usage_limit_pauses_and_retries(db, fake_claude, monkeypatch):
    slept = []

    async def sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr(grader.asyncio, "sleep", sleep)
    reset = int((datetime.now() + timedelta(minutes=10)).timestamp())
    info = RateLimitInfo(status="rejected", resets_at=reset, rate_limit_type="five_hour")
    fake_claude["replies"] += [
        [RateLimitEvent(rate_limit_info=info, uuid="u", session_id="s")],
        [_result(structured=dict(GRADE))],
    ]
    await grader._grade_with_limits(1)
    assert slept and 0 < slept[0] < 3600
    with db() as s:
        assert s.get(ModelTestResult, 1).status == "graded"
        assert s.get(ModelTestRun, "r1").grader_paused_until is None


async def test_limit_longer_than_allowed_gives_up(db, fake_claude):
    reset = int((datetime.now() + timedelta(hours=5)).timestamp())
    info = RateLimitInfo(status="rejected", resets_at=reset, rate_limit_type="seven_day")
    fake_claude["replies"].append([RateLimitEvent(rate_limit_info=info, uuid="u", session_id="s")])
    with pytest.raises(grader.GraderError, match="Wartezeit"):
        await grader._grade_with_limits(1)


async def test_finish_grades_the_rest_and_writes_the_assessment(db, fake_claude):
    fake_claude["replies"] += [
        [_result(structured=dict(GRADE))],
        [_result(text="## Kurzfazit\nGut.")],
    ]
    await grader.finish("r1")
    with db() as s:
        assert s.get(ModelTestResult, 1).status == "graded"
        assert s.get(ModelTestRun, "r1").assessment.startswith("## Kurzfazit")
    assert "Kennzahlen dieses Tests" in fake_claude["calls"][1]["prompt"]


def test_assessment_prompt_compares_with_earlier_tests(db):
    with db() as s:
        s.add(
            ModelTestRun(
                id="r0",
                label="K1",
                endpoint_id="e",
                model="alt",
                runs=1,
                question_ids=["ALG-13"],
                options={},
                status="done",
                started_at=datetime(2026, 11, 1),
            )
        )
        s.flush()
        s.add(
            ModelTestResult(
                run_id="r0",
                question_id="ALG-13",
                run_no=1,
                status="graded",
                grade={**GRADE, "score": 2},
                metrics={},
            )
        )
        s.commit()
    text = grader.assessment_prompt("r1")
    assert '"label": "K1"' in text and '"ALG-13": 2.0' in text


# ── Sign-in and figures ─────────────────────────────────────────────────────


def test_token_is_stored_encrypted(token):
    raw = open(claude_auth.TOKEN_PATH, encoding="utf-8").read()
    assert TOKEN not in raw and claude_auth.get_token() == TOKEN
    with pytest.raises(ValueError):
        claude_auth.set_token("mein-passwort")
    assert claude_auth.clear_token() and claude_auth.get_token() is None


def _fake_cli(tmp_path, body: str):
    (tmp_path / "bin").mkdir(exist_ok=True)
    fake = tmp_path / "bin" / "claude"  # tmp_path/claude is the config dir
    fake.write_text("#!" + sys.executable + "\n" + body)
    fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
    return fake


# What `claude auth login` does without a terminal (measured with 2.1.334).
LOGIN_CLI = (
    "import os, sys\n"
    "if sys.argv[1:] == ['--version']:\n"
    "    print('2.1.300 (Claude Code)'); sys.exit(0)\n"
    "assert sys.argv[1:] == ['auth', 'login', '--claudeai'], sys.argv\n"
    "assert 'CLAUDE_CODE_OAUTH_TOKEN' not in os.environ\n"
    "print('Opening browser to sign in\u2026')\n"
    "print('If the browser didn\\'t open, visit:')\n"
    "print('https://claude.ai/oauth/authorize?abc')\n"
    "sys.stdout.write('Paste code here if prompted > '); sys.stdout.flush()\n"
    "code = sys.stdin.readline().strip()\n"
    "if code != 'XYZ':\n"
    "    print(\"Couldn't log in: That code wasn't accepted. Sign in again.\"); sys.exit(1)\n"
    "open(os.path.join(os.environ['CLAUDE_CONFIG_DIR'], '.credentials.json'), 'w').write('{}')\n"
    "print('Login successful.')\n"
)


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a script with a shebang")
def test_sign_in_in_talos_with_a_fake_cli(token, monkeypatch, tmp_path):
    fake = _fake_cli(tmp_path, LOGIN_CLI)
    monkeypatch.setattr(claude_auth, "cli_path", lambda: str(fake))
    state = claude_auth.start_login()
    assert (
        state["state"] == "waiting_code" and state["url"] == "https://claude.ai/oauth/authorize?abc"
    )
    assert claude_auth.submit_code("XYZ")["state"] == "done"
    # The saved sign-in is used from now on; the old token would win over it.
    assert claude_auth.has_saved_login() and claude_auth.get_token() is None
    assert claude_auth.signed_in() and "CLAUDE_CODE_OAUTH_TOKEN" not in claude_auth.cli_env()


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a script with a shebang")
def test_rejected_code_fails_with_the_cli_s_reason(token, monkeypatch, tmp_path):
    fake = _fake_cli(tmp_path, LOGIN_CLI)
    monkeypatch.setattr(claude_auth, "cli_path", lambda: str(fake))
    assert claude_auth.start_login()["state"] == "waiting_code"
    state = claude_auth.submit_code("wrong")
    assert state["state"] == "failed"
    assert state["error"].startswith("Couldn't log in: That code wasn't accepted")
    assert claude_auth.get_token() == TOKEN and not claude_auth.has_saved_login()


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a script with a shebang")
async def test_status_names_account_plan_and_cli(token, monkeypatch, tmp_path):
    fake = _fake_cli(
        tmp_path,
        "import json, sys\n"
        "if sys.argv[1:] == ['--version']:\n"
        "    print('2.1.300 (Claude Code)'); sys.exit(0)\n"
        "print(json.dumps({'loggedIn': True, 'authMethod': 'claude.ai', 'email': 'a@b.de',"
        " 'orgName': 'Firma', 'subscriptionType': 'max', 'planTier': 'max_5x',"
        " 'loginExpiresAt': '2027-01-02T05:19:20Z', 'configDirectory': '/x'}))\n",
    )
    monkeypatch.setattr(claude_auth, "cli_path", lambda: str(fake))
    monkeypatch.setattr(claude_auth, "cli_source", lambda: "bundled")
    monkeypatch.setattr(
        claude_auth,
        "check_releases",
        lambda force=False: {"latest": "2.1.337", "stable": "2.1.332"},
    )
    info = await claude_auth.auth_status()
    assert info["status"]["email"] == "a@b.de" and info["status"]["planTier"] == "max_5x"
    assert "configDirectory" not in info["status"]
    assert info["cli_info"] == {"version": "2.1.300", "source": "bundled"}
    assert info["releases"]["latest"] == "2.1.337"
    assert (
        info["token"]["expires_at"] == info["token"]["saved_at"] + claude_auth.SETUP_TOKEN_VALID_S
    )


def test_update_installs_a_checked_release_and_bundled_goes_back(monkeypatch, tmp_path):
    import hashlib
    import io

    monkeypatch.setattr(claude_auth, "CLI_DIR", str(tmp_path / "cli"))
    monkeypatch.setattr(claude_auth, "platform_key", lambda: "linux-arm64")
    monkeypatch.setattr(claude_auth, "bundled_cli", lambda: "/bundled/claude")
    body = b"binary" * 1000
    manifest = {
        "platforms": {
            "linux-arm64": {
                "binary": "claude",
                "checksum": hashlib.sha256(body).hexdigest(),
                "size": len(body),
            }
        }
    }

    def fetch(url, timeout=15):
        if url.endswith("/latest"):
            return b"2.1.337\n"
        if url.endswith("/manifest.json"):
            return json.dumps(manifest).encode()
        raise AssertionError(url)

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(claude_auth, "_fetch", fetch)
    monkeypatch.setattr(claude_auth.urllib.request, "urlopen", lambda req, timeout=60: Resp(body))
    monkeypatch.setattr(claude_auth, "cli_version", lambda path=None: "2.1.337")
    claude_auth.start_update("latest")
    for _ in range(100):
        if claude_auth.update_state()["state"] != "downloading":
            break
        time.sleep(0.05)
    state = claude_auth.update_state()
    assert state["state"] == "done" and state["version"] == "2.1.337" and state["done"] == len(body)
    inst = claude_auth.installed_cli()
    assert inst["version"] == "2.1.337" and open(inst["path"], "rb").read() == body
    assert claude_auth.cli_path() == inst["path"] and claude_auth.cli_source() == "installed"

    claude_auth.use_bundled()
    assert claude_auth.installed_cli() is None and claude_auth.cli_path() == "/bundled/claude"
    assert os.listdir(tmp_path / "cli") == []


def test_update_with_a_wrong_checksum_is_discarded(monkeypatch, tmp_path):
    import io

    monkeypatch.setattr(claude_auth, "CLI_DIR", str(tmp_path / "cli"))
    monkeypatch.setattr(claude_auth, "platform_key", lambda: "linux-x64")
    manifest = {"platforms": {"linux-x64": {"binary": "claude", "checksum": "0" * 64, "size": 3}}}
    monkeypatch.setattr(
        claude_auth, "_fetch", lambda url, timeout=15: json.dumps(manifest).encode()
    )

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(claude_auth.urllib.request, "urlopen", lambda req, timeout=60: Resp(b"bad"))
    claude_auth.start_update("2.1.337")
    for _ in range(100):
        if claude_auth.update_state()["state"] != "downloading":
            break
        time.sleep(0.05)
    assert claude_auth.update_state()["state"] == "failed"
    assert "Prüfsumme" in claude_auth.update_state()["error"]
    assert claude_auth.installed_cli() is None and os.listdir(tmp_path / "cli") == []


def test_figures_per_category():
    rows = [
        {
            "question_id": "ALG-01",
            "status": "graded",
            "grade": {**GRADE, "solved": "ja", "score": 5},
            "metrics": {"Antwortzeit [s]": 10},
        },
        {
            "question_id": "ALG-02",
            "status": "graded",
            "grade": {**GRADE, "hallucination": "ja"},
            "metrics": {"Antwortzeit [s]": 30},
        },
        {
            "question_id": "SQL-01",
            "status": "answered",
            "grade": None,
            "metrics": {"Antwortzeit [s]": 5},
        },
        {"question_id": "SQL-02", "status": "pending", "grade": None, "metrics": {}},
    ]
    out = stats.summarize(rows)
    alg = out["by_category"]["ALG"]
    assert (alg["success"], alg["score"], alg["hallucinations"], alg["time_median_s"]) == (
        0.75,
        4.5,
        1,
        20.0,
    )
    assert out["by_category"]["SQL"]["graded"] == 0 and out["total"]["answered"] == 3


def test_cli_env_uses_its_own_config_dir(token):
    env = claude_auth.cli_env()
    assert env["CLAUDE_CONFIG_DIR"] == claude_auth.CONFIG_DIR and os.path.isdir(
        claude_auth.CONFIG_DIR
    )


def test_wrapped_link_is_joined():
    out = (
        "Browser didn't open? Use the URL below to sign in\n"
        "https://claude.ai/oauth/authorize?code=true&client_id=abc&scope=user%3Ainfer\n"
        "ence&state=xyz\n"
        "\n"
        "Paste code here if prompted >\n"
    )
    assert claude_auth.extract_url(out).endswith("scope=user%3Ainference&state=xyz")


def test_failure_line_drops_the_prompt():
    text = (
        "If the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?x\n"
        "Paste code here if prompted > Couldn't log in: That code wasn't accepted.\n"
    )
    assert claude_auth.failure_line(text) == "Couldn't log in: That code wasn't accepted."
