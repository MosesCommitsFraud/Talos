"""Optional SQL connection selected for one chat turn and its child tasks."""

from contextvars import ContextVar

sql_target: ContextVar[str | None] = ContextVar("sql_target", default=None)


def scoped_connections(conns: list[dict]) -> list[dict]:
    target = sql_target.get()
    if target is None:
        return conns
    matches = [c for c in conns if str(c.get("id") or c["name"]) == target]
    return matches if len(matches) == 1 else []
