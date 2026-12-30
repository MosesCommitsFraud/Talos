"""Compressed delivery: gzip for API answers, prebuilt files for the web app.

Two parts, because the two cases differ:

* ``CompressionMiddleware`` gzips complete answers (JSON, HTML, text) on the
  fly. It only touches an answer that arrives in one piece, so event streams,
  downloads and range requests pass through untouched and are never held back.
* ``PrecompressedStatic`` serves the ``.br``/``.gz`` files the web build puts
  next to its assets. Compressing the 2.8 MB start script per request would cost
  the event loop tens of milliseconds each time.
"""

import gzip
import mimetypes
import os

from starlette.datastructures import Headers, MutableHeaders
from starlette.staticfiles import StaticFiles

# Below this a gzip frame saves nothing worth the work.
MIN_BYTES = 1024
# 5 is within a few percent of 9 on JSON at a fraction of the time.
GZIP_LEVEL = 5
_COMPRESSIBLE = (
    "application/json",
    "application/javascript",
    "application/manifest+json",
    "image/svg+xml",
    "text/",
)


def accepted_encodings(header: str) -> set:
    """Encodings a client accepts, leaving out the ones it refuses with q=0."""
    out = set()
    for part in (header or "").split(","):
        name, _, params = part.strip().partition(";")
        q = params.replace(" ", "")
        if name and not (q.startswith("q=0") and q[2:].strip("0.") == ""):
            out.add(name.strip().lower())
    return out


def _worth_compressing(headers: Headers, body: bytes) -> bool:
    if len(body) < MIN_BYTES or "content-encoding" in headers or "content-range" in headers:
        return False
    kind = headers.get("content-type", "").split(";")[0].strip().lower()
    return kind != "text/event-stream" and kind.startswith(_COMPRESSIBLE)


class CompressionMiddleware:
    """Gzip answers that are sent in one piece. Plain ASGI, no per-chunk cost."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or "gzip" not in accepted_encodings(
            Headers(scope=scope).get("accept-encoding", "")
        ):
            await self.app(scope, receive, send)
            return

        start = None

        async def send_compressed(message):
            nonlocal start
            if message["type"] == "http.response.start":
                # Held until the first body part shows whether it is complete.
                start = message
                return
            if start is not None:
                head, start = start, None
                if (
                    message["type"] == "http.response.body"
                    and not message.get("more_body", False)
                    and head["status"] == 200
                    and _worth_compressing(Headers(raw=head["headers"]), message.get("body", b""))
                ):
                    body = gzip.compress(message["body"], GZIP_LEVEL, mtime=0)
                    headers = MutableHeaders(raw=list(head["headers"]))
                    headers["Content-Encoding"] = "gzip"
                    headers["Content-Length"] = str(len(body))
                    headers.add_vary_header("Accept-Encoding")
                    head = {**head, "headers": headers.raw}
                    message = {**message, "body": body}
                await send(head)
            await send(message)

        await self.app(scope, receive, send_compressed)


class PrecompressedStatic(StaticFiles):
    """Static files that prefer a ``.br`` or ``.gz`` sibling when there is one."""

    async def get_response(self, path, scope):
        request_headers = Headers(scope=scope)
        if scope["method"] in ("GET", "HEAD") and "range" not in request_headers:
            accepted = accepted_encodings(request_headers.get("accept-encoding", ""))
            for encoding, suffix in (("br", ".br"), ("gzip", ".gz")):
                if encoding not in accepted:
                    continue
                full_path, stat_result = self.lookup_path(path + suffix)
                if stat_result is None or not os.path.isfile(full_path):
                    continue
                response = self.file_response(full_path, stat_result, scope)
                if response.status_code == 200:
                    media_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
                    if media_type.startswith("text/"):
                        media_type += "; charset=utf-8"
                    response.headers["Content-Type"] = media_type
                    response.headers["Content-Encoding"] = encoding
                response.headers.add_vary_header("Accept-Encoding")
                return response
        return await super().get_response(path, scope)
