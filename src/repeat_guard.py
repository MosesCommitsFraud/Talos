"""Identity of a tool call, for the loop-breaker in agent_loop.

Two calls are the same when the tool and its complete arguments match. Comparing
only the start of the arguments would count two scripts with the same imports,
or two queries with the same SELECT list, as one call.

This module used to send the model reminders after the 3rd and 5th identical
call in a row. In the model tests of November 2026 (707 answers) none was ever
sent, so they were removed: the model decides when to change course, and the
loop-breaker stays the backstop for one that keeps repeating itself.
"""

from __future__ import annotations

import hashlib
from typing import Any


def call_signature(block: Any) -> str:
    """Identity of a tool call: the tool and its complete arguments."""
    content = (getattr(block, "content", "") or "").strip()
    digest = hashlib.sha1(content.encode("utf-8", "replace")).hexdigest()
    return f"{getattr(block, 'tool_type', '')}:{digest}"
