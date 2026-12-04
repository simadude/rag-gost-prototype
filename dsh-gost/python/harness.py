"""Стенд под fake-cordis: плагин регистрируется в реальном Cordis Context.

Зачем: unit-стенд должен звать настоящий `apply()` плагина и павильон событий
Cordis (`tools/pre-execute` waterfall, `tools/post-execute`), а не поддельную
эмуляцию. `ctx.effect`, `ctx.inject`, `ctx.on` — настоящие.
"""
from __future__ import annotations

import json
import sys


def emit(payload: dict, code: int = 0) -> None:
    print(json.dumps(payload, ensure_ascii=False))
    sys.exit(code)


class FakeWebServer:
    """Маршруты плагина + прямой вызов handler(req, res) без HTTP."""

    def __init__(self) -> None:
        self.routes: dict[str, object] = {}

    def register(self, route):
        self.routes[route["path"]] = route
        return lambda: self.routes.pop(route["path"], None)

    def call(self, path: str, query: str = "") -> dict:
        route = self.routes.get(path)
        if route is None:
            return {"status": 404, "routes": sorted(self.routes)}
        result: dict = {}

        class Req:
            method = "GET"

            def __init__(self, url: str) -> None:
                self.url = url

        class Res:
            status = 0
            headers: dict = {}
            body = b""

            def writeHead(self, status, headers=None):  # noqa: N802
                self.status = status
                self.headers = headers or {}

            def end(self, chunk=b""):
                self.body = chunk if isinstance(chunk, bytes) else str(chunk).encode()

        import asyncio

        try:
            asyncio.run(route["handler"](Req(f"{path}?{query}" if query else path), Res()))  # type: ignore[arg-type]
        except Exception as exc:  # noqa: BLE001
            result["error"] = f"{type(exc).__name__}: {exc}"
        result["status"] = Res.status
        try:
            result["json"] = json.loads(Res.body.decode() or "null")
        except json.JSONDecodeError:
            result["body"] = Res.body.decode(errors="replace")[:200]
        return result


class FakeTools:
    def __init__(self) -> None:
        self.items: dict[str, object] = {}

    def register(self, definition, *_args, **_kwargs):
        self.items[definition["name"]] = definition
        return lambda: self.items.pop(definition["name"], None)
