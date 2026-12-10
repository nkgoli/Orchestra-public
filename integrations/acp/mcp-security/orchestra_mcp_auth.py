"""Per-launch authentication at the bundled server's actual ASGI boundary (NFR-SEC-001)."""
from __future__ import annotations

import functools
import hmac
import os
import re


def take_bearer_token() -> str:
    """Consume the private launch credential before upstream code or subprocesses inherit it."""
    token = os.environ.pop("ORCHESTRA_MCP_BEARER_TOKEN", "")
    if re.fullmatch(r"[a-f0-9]{64}", token) is None:
        raise RuntimeError("MCP_BUNDLED_AUTHENTICATION_REQUIRED")
    return token


class BearerAuthentication:
    """Authenticate every HTTP exchange before MCP session lookup; preserve lifespan and streaming."""
    def __init__(self, app, token: str):
        self.app = app
        self.expected = ("Bearer " + token).encode("ascii")

    async def __call__(self, scope, receive, send):
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        if scope["type"] == "http":
            headers = [value for key, value in scope.get("headers", []) if key.lower() == b"authorization"]
            if len(headers) != 1 or not hmac.compare_digest(headers[0], self.expected):
                await send({"type": "http.response.start", "status": 401, "headers": [
                    (b"www-authenticate", b"Bearer"), (b"cache-control", b"no-store"), (b"content-length", b"0")]})
                await send({"type": "http.response.body", "body": b""})
                return
        await self.app(scope, receive, send)


def install_http_authentication(server_class, token: str, factory_names: tuple[str, ...]) -> None:
    """Wrap pinned HTTP app factories, with no downstream unauthenticated TCP listener."""
    if re.fullmatch(r"[a-f0-9]{64}", token) is None or not factory_names:
        raise RuntimeError("MCP_BUNDLED_AUTHENTICATION_REQUIRED")
    for name in factory_names:
        factory = getattr(server_class, name, None)
        if not callable(factory) or getattr(factory, "_orchestra_authenticated", False):
            raise RuntimeError("MCP_BUNDLED_AUTHENTICATION_UNSUPPORTED")

        def wrap(original):
            @functools.wraps(original)
            def authenticated_app(self, *args, **kwargs):
                app = original(self, *args, **kwargs)
                # Outermost Starlette middleware also covers auxiliary HTTP routes.
                app.add_middleware(BearerAuthentication, token=token)
                return app
            authenticated_app._orchestra_authenticated = True
            return authenticated_app

        setattr(server_class, name, wrap(factory))
