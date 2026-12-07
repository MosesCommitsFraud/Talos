"""One-shot sandbox commands (/exec) get no terminal on stdin.

A model ran `python - 1 dbg.py` in the model test: `python -` reads its script
from stdin, the pty stayed open, and the turn hung until the 45-minute limit.
With stdin on /dev/null such a command ends at once with EOF."""

import asyncio

from sandbox import sandboxd


def test_exec_runs_without_stdin_and_terminals_keep_it(monkeypatch, tmp_path):
    made = []

    class FakeRunner:
        def __init__(self, **kw):
            made.append(kw)

        async def log_output(self, proc):
            proc.status = "done"
            proc.exit_code = 0

    monkeypatch.setattr(sandboxd, "PtyRunner", FakeRunner)
    monkeypatch.setattr(sandboxd, "PROCESS_LOG_ROOT", tmp_path)
    monkeypatch.setattr(sandboxd, "_workspace", lambda u, c: ("talos_x", tmp_path))
    monkeypatch.setattr(sandboxd, "_get_session_cwd", lambda u, c, w, s="": tmp_path)
    monkeypatch.setattr(sandboxd, "quota_refusal", lambda u: "")
    monkeypatch.setattr(sandboxd, "_unshare_mentioned", lambda *a: None)
    monkeypatch.setattr(sandboxd, "_collect_new_images", lambda w, t: ([], ""))

    async def go():
        await sandboxd.exec_route("u", "c", sandboxd.ExecRequest(kind="bash", command="python -"))
        await sandboxd.create_terminal_route("u", "c")

    asyncio.run(go())
    assert [m["interactive"] for m in made] == [False, True]
