"""ASGI middleware every request passes: a size limit that also covers chunked bodies, and the
security headers. Plain ASGI, so it holds before any framework code reads the body."""
import json

HEADERS = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "cross-origin-opener-policy": "same-origin",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
}


class TooLarge(Exception):
    pass


class Harden:
    def __init__(self, app, max_body=256 * 1024):
        self.app, self.max_body = app, max_body

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started, read = False, 0

        async def send_hardened(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                have = {k.lower() for k, _ in message.get("headers", [])}
                message = {**message, "headers": list(message.get("headers", []))
                           + [(k.encode(), v.encode()) for k, v in HEADERS.items() if k.encode() not in have]}
            await send(message)

        async def receive_limited():
            nonlocal read
            message = await receive()
            if message["type"] == "http.request":
                read += len(message.get("body", b""))
                if read > self.max_body:
                    raise TooLarge
            return message

        async def refuse():
            body = json.dumps({"detail": "The request is too large."}).encode()
            await send_hardened({"type": "http.response.start", "status": 413,
                                 "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            await send_hardened({"type": "http.response.body", "body": body})

        length = dict(scope["headers"]).get(b"content-length", b"0")
        if not length.isdigit() or int(length) > self.max_body:
            return await refuse()
        try:
            await self.app(scope, receive_limited, send_hardened)
        except TooLarge:
            if not started:
                await refuse()
