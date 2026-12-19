"""브라우저(Pyodide) 안에서 백엔드를 그대로 돌리기 위한 준비.

- 스레드가 없으므로 FastAPI/Starlette 가 쓰는 anyio.to_thread 를 바로 부르는 것으로 바꾼다.
- 브라우저에서는 AI(외부 API) 호출을 할 수 없으므로 anthropic 은 빈 모듈로 둔다.
- 요청은 ASGI 로 직접 넘긴다 (HTTP 서버 없음).
"""

import os
import sys
import types

os.environ.setdefault("DT_DATA_DIR", "/data")
os.environ.setdefault("DT_DEMO", "1")
os.environ["DT_BROWSER"] = "1"

# ---- anthropic 대신 (브라우저에서는 외부 API 를 부를 수 없다)
_a = types.ModuleType("anthropic")


class _Err(Exception):
    def __init__(self, message="", *a, **k):
        super().__init__(message)
        self.message = message


for _n in ("APIError", "AuthenticationError", "RateLimitError", "APIConnectionError", "APIStatusError", "BadRequestError"):
    setattr(_a, _n, type(_n, (_Err,), {}))


class Anthropic:
    def __init__(self, *a, **k):
        raise _a.APIConnectionError("브라우저 체험판에서는 AI 기능을 쓸 수 없습니다. PC에서 실행한 버전에서 써 주세요.")


_a.Anthropic = Anthropic
sys.modules["anthropic"] = _a

# ---- 스레드 없이
import anyio.to_thread  # noqa: E402


async def _run_sync(func, *args, abandon_on_cancel=False, cancellable=None, limiter=None):
    return func(*args)


anyio.to_thread.run_sync = _run_sync

from app import ai  # noqa: E402
from app.main import app  # noqa: E402


def _no_ai():
    raise ai.AIError("브라우저 체험판에서는 AI 기능을 쓸 수 없습니다. PC에서 실행한 버전에서 써 주세요.")


ai._client = _no_ai


async def handle(method, path, query, headers, body):
    """headers: [[name, value], ...]  body: bytes. 돌려줌: (status, [[name, value]], bytes)"""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": query.encode(),
        "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers],
        "client": ("browser", 0),
        "server": ("browser", 80),
    }
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": bytes(body), "more_body": False}

    status = 500
    out_headers = []
    chunks = []

    async def send(msg):
        nonlocal status, out_headers
        if msg["type"] == "http.response.start":
            status = msg["status"]
            out_headers = [[k.decode("latin-1"), v.decode("latin-1")] for k, v in msg.get("headers", [])]
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))

    await app(scope, receive, send)
    return status, out_headers, b"".join(chunks)
