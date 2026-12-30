"""Live text of a document while the model writes it, sent piece by piece.

Each update used to carry the whole document so far, once per token. For a 20 KB
document that added up to about 50 MB on the wire and in the replay buffer.
"""

import time
from typing import Any, Dict, Optional

# Ten updates a second read as fluent; the finished text arrives with doc_update.
INTERVAL_SECONDS = 0.1


class DocDeltas:
    """Turns "the text so far" into updates that carry only what is new."""

    def __init__(self, interval: float = INTERVAL_SECONDS):
        self._interval = interval
        self.reset()

    def reset(self) -> None:
        """Start over for the next document."""
        self._sent = ""
        self._next = 0.0

    def due(self) -> bool:
        """Whether enough time has passed to work out and send an update."""
        return time.monotonic() >= self._next

    def event(self, text: str) -> Optional[Dict[str, Any]]:
        """The update that brings a client from the last sent text to `text`.

        `append` normally. When the text changed further back, which happens
        while an escape sequence is still incomplete, `content` replaces it.
        """
        if len(text) <= len(self._sent):
            return None
        if text.startswith(self._sent):
            event = {"type": "doc_stream_delta", "append": text[len(self._sent) :]}
        else:
            event = {"type": "doc_stream_delta", "content": text}
        self._sent = text
        self._next = time.monotonic() + self._interval
        return event
