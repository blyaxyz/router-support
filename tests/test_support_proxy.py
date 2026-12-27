from __future__ import annotations

import asyncio
import gzip
import json
import os
import threading
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Network
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from backend.database import Database
from backend.main import create_app
from backend.access import LoginAttemptLimiter
from backend.proxy import (
    WEBSOCKET_MAX_MESSAGE_BYTES,
    SupportProxyMiddleware,
)
from backend.security import token_digest

UUID = "123e4567-e89b-12d3-a456-426614174000"
PUBLIC_KEY = "ssh-ed25519 " + "A" * 48
SESSION_TOKEN = "support-session-token-for-tests"
DOMAIN = "support.example.test"


def settings(tmp_path: Path):
    from backend.config import Settings

    return Settings(
        database_path=tmp_path / "proxy-test.db",
        bootstrap_token="bootstrap-test-token",
        engineer_token="engineer-test-token",
        device_token_pepper="test-pepper-not-for-production",
        ssh_host="support.example.com",
        ssh_host_key="ssh-ed25519 AAAATESTHOSTKEY",
        ssh_user="router-tunnel",
        ssh_port=2222,
        reverse_port_start=22001,
        reverse_port_end=22003,
        authorized_keys_file=tmp_path / "authorized_keys",
        support_private_key=tmp_path / "support_key",
        support_public_key=tmp_path / "support_key.pub",
        public_base_domain=DOMAIN,
        support_session_seconds=3600,
        heartbeat_timeout_seconds=90,
        panel_allowed_networks=(IPv4Network("0.0.0.0/0"),),
        ip_lookup_url="",
    )


def session_row(database: Database, settings_object, web_port: int = 31001) -> int:
    now = datetime.now(UTC).replace(microsecond=0)
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO routers
               (uuid, name, ssh_port, public_key, token_digest, created_at, last_seen)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (UUID, "router-1", 22001, PUBLIC_KEY, "digest", now.isoformat(), now.isoformat()),
        )
        router_id = connection.execute(
            "SELECT id FROM routers WHERE uuid = ?", (UUID,)
        ).fetchone()["id"]
        connection.execute(
            """INSERT INTO support_sessions
               (router_id, started_at, expires_at, status, token_digest,
                web_port, v2raya_port, nfqws2_port)
               VALUES (?, ?, ?, 'active', ?, ?, ?, ?)""",
            (
                router_id,
                now.isoformat(),
                (now + timedelta(hours=1)).isoformat(),
                token_digest(SESSION_TOKEN, settings_object.device_token_pepper),
                web_port,
                web_port + 1,
                web_port + 2,
            ),
        )
    return router_id


def http_scope(host: str, path: str = "/", cookie: str = "") -> dict:
    headers = [(b"host", host.encode()), (b"cookie", f"user=value".encode())]
    if cookie:
        headers.append((b"cookie", cookie.encode()))
    return {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 50000),
        "server": (DOMAIN, 80),
    }


def make_receive():
    """ASGI receive that delivers one empty body and then a disconnect.

    StreamingResponse keeps a disconnect listener alive next to the body
    iterator, so the fake must both yield to the event loop and terminate.
    """
    state = {"served_body": False}

    async def receive():
        if not state["served_body"]:
            state["served_body"] = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await asyncio.sleep(0)
        return {"type": "http.disconnect"}

    return receive


class UnreachableApp:
    async def __call__(self, scope, receive, send):
        raise AssertionError("the support proxy must handle service requests itself")


class FakeUpstream:
    """Minimal stand-in for httpx.AsyncClient.stream()."""

    def __init__(self, chunks, headers=None, status_code=200, error=None):
        self.chunks = chunks
        self.headers = headers or {}
        self.status_code = status_code
        self.error = error
        self.consumed: list[bytes] = []
        self.entered = False
        self.closed = False

    async def __aenter__(self):
        self.entered = True
        if self.error is not None:
            raise self.error
        return self

    async def __aexit__(self, *exc_info):
        self.closed = True
        return False

    async def aiter_raw(self):
        for chunk in self.chunks:
            self.consumed.append(chunk)
            yield chunk


class FakeHttpClient:
    def __init__(self, upstream):
        self.upstream = upstream
        self.calls: list[dict] = []

    def stream(self, method, url, content=None, headers=None):
        self.calls.append(
            {"method": method, "url": url, "content": content, "headers": headers}
        )
        return self.upstream


def test_service_proxy_streams_body_after_response_headers(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    upstream = FakeUpstream(
        [b"chunk-one", b"chunk-two"],
        headers=httpx.Headers([
            ("content-type", "text/plain"),
            ("content-length", "18"),
            ("content-encoding", "gzip"),
            ("set-cookie", "sysauth=one; Path=/"),
            ("set-cookie", "theme=dark; Path=/"),
            ("set-cookie", "rs_access=upstream-must-not-overwrite; Path=/"),
        ]),
    )
    client = FakeHttpClient(upstream)
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=client
    )
    sent: list[dict] = []

    async def send(message):
        sent.append(message)
        if message["type"] == "http.response.start":
            # Nothing may be read from the router before the headers are out.
            assert upstream.consumed == []

    asyncio.run(
        middleware(
            http_scope(f"web.{DOMAIN}", cookie=f"rs_access={SESSION_TOKEN}"),
            make_receive(),
            send,
        )
    )

    assert sent[0]["type"] == "http.response.start"
    response_headers = {
        key.decode().lower(): value.decode()
        for key, value in sent[0]["headers"]
    }
    assert response_headers["content-encoding"] == "gzip"
    assert response_headers["content-length"] == "18"
    set_cookies = [
        value.decode()
        for key, value in sent[0]["headers"]
        if key.decode().lower() == "set-cookie"
    ]
    assert set_cookies == ["sysauth=one; Path=/", "theme=dark; Path=/"]
    body = b"".join(
        message.get("body", b"") for message in sent if message["type"] == "http.response.body"
    )
    assert body == b"chunk-onechunk-two"
    assert upstream.consumed == [b"chunk-one", b"chunk-two"]
    assert upstream.closed is True

    call = client.calls[0]
    assert call["url"] == "http://127.0.0.1:31001/"
    forwarded = {key.lower() for key, _ in call["headers"]}
    assert "host" not in forwarded
    assert "cookie" in forwarded
    cookie = next(value for key, value in call["headers"] if key.lower() == "cookie")
    assert cookie == "user=value"
    assert "rs_access" not in cookie


def test_service_proxy_reports_unreachable_service_as_bad_gateway(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    client = FakeHttpClient(
        FakeUpstream([], error=httpx.ConnectError("connection refused"))
    )
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=client
    )
    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    asyncio.run(
        middleware(
            http_scope(f"web.{DOMAIN}", cookie=f"rs_access={SESSION_TOKEN}"),
            make_receive(),
            send,
        )
    )

    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 502


class ChunkedServiceHandler(BaseHTTPRequestHandler):
    payload = b""

    def do_GET(self):  # noqa: N802 - http.server naming
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(self.payload)))
        self.end_headers()
        self.wfile.write(self.payload)

    def log_message(self, *args):
        pass


def test_service_proxy_forwards_compressed_payload_unchanged(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    original = os.urandom(1024 * 256)
    payload = gzip.compress(original)
    ChunkedServiceHandler.payload = payload

    server = ThreadingHTTPServer(("127.0.0.1", 0), ChunkedServiceHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        app = create_app(configured)
        headers = {
            "Host": f"web.{DOMAIN}",
            "Cookie": f"rs_access={SESSION_TOKEN}",
        }
        with TestClient(app, client=("127.0.0.1", 50000)) as client:
            # Startup marks previously active sessions as interrupted, so the
            # session has to be created after the API has booted.
            session_row(database, configured, web_port=port)
            response = client.get("/firmware.bin", headers=headers)
        assert response.status_code == 200
        assert response.headers["content-encoding"] == "gzip"
        assert response.headers["content-length"] == str(len(payload))
        # httpx decodes the preserved gzip framing, so the decoded payload has
        # to match the original bytes exactly.
        assert response.content == original
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


class FakeWebSocketUpstream:
    def __init__(self, messages, subprotocol=None, block_forever=True):
        self.messages = messages
        self.subprotocol = subprotocol
        self.block_forever = block_forever
        self.sent: list[str] = []
        self.closed = False

    async def __aiter__(self):
        for message in self.messages:
            yield message
        if self.block_forever:
            await asyncio.Event().wait()

    async def send(self, data):
        self.sent.append(data)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        self.closed = True
        return False


class FakeWebSocketConnector:
    def __init__(self, upstream):
        self.upstream = upstream
        self.targets: list[tuple[str, dict]] = []

    def __call__(self, target, **kwargs):
        self.targets.append((target, kwargs))
        return self.upstream


def websocket_scope(host: str, cookie: str = "", subprotocols=None) -> dict:
    headers = [
        (b"host", host.encode()),
        (b"cookie", f"user=value".encode()),
        (b"origin", b"https://public.example"),
    ]
    if cookie:
        headers.append((b"cookie", cookie.encode()))
    return {
        "type": "websocket",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "scheme": "ws",
        "path": "/live",
        "raw_path": b"/live",
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 50000),
        "server": (DOMAIN, 80),
        "subprotocols": subprotocols or [],
        "extensions": {},
    }


def run_websocket_proxy(middleware, scope, incoming):
    sent: list[dict] = []
    state = {"index": 0}

    async def receive():
        index = state["index"]
        state["index"] = index + 1
        return incoming[min(index, len(incoming) - 1)]

    async def send(message):
        sent.append(message)

    asyncio.run(middleware(scope, receive, send))
    return sent


def test_websocket_proxy_bridges_both_directions(tmp_path, monkeypatch):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    upstream = FakeWebSocketUpstream(["pong"])
    connector = FakeWebSocketConnector(upstream)
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=FakeHttpClient(FakeUpstream([]))
    )
    monkeypatch.setattr(
        SupportProxyMiddleware, "_websocket_connect", staticmethod(lambda: connector)
    )

    incoming = [
        {"type": "websocket.connect"},
        {"type": "websocket.receive", "text": "ping"},
        {"type": "websocket.disconnect", "code": 1000},
    ]
    sent = run_websocket_proxy(
        middleware, websocket_scope(f"web.{DOMAIN}", f"rs_access={SESSION_TOKEN}"), incoming
    )

    accept = next(message for message in sent if message["type"] == "websocket.accept")
    assert accept["subprotocol"] is None
    assert {"type": "websocket.send", "text": "pong"} in sent
    assert upstream.sent == ["ping"]
    assert upstream.closed is True

    target, kwargs = connector.targets[0]
    assert target == "ws://127.0.0.1:31001/live"
    # An unlimited inbound buffer would let one connection exhaust API memory.
    assert kwargs["max_size"] == WEBSOCKET_MAX_MESSAGE_BYTES
    forwarded = {name.lower() for name, _ in kwargs["additional_headers"]}
    assert "host" not in forwarded
    assert "cookie" in forwarded
    cookie = next(
        value for name, value in kwargs["additional_headers"]
        if name.lower() == "cookie"
    )
    assert cookie == "user=value"
    assert "rs_access" not in cookie
    assert "origin" not in forwarded
    assert "sec-websocket-key" not in forwarded


def test_websocket_proxy_rejects_connections_without_a_session(tmp_path, monkeypatch):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    upstream = FakeWebSocketUpstream([])
    connector = FakeWebSocketConnector(upstream)
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=FakeHttpClient(FakeUpstream([]))
    )
    monkeypatch.setattr(
        SupportProxyMiddleware, "_websocket_connect", staticmethod(lambda: connector)
    )

    sent = run_websocket_proxy(
        middleware,
        websocket_scope(f"web.{DOMAIN}", "rs_access=wrong-token"),
        [{"type": "websocket.connect"}],
    )

    assert sent == [{"type": "websocket.close", "code": 4401, "reason": ""}]
    assert connector.targets == []


def test_support_proxy_client_is_closed_on_shutdown(tmp_path):
    configured = settings(tmp_path)
    app = create_app(configured)
    with TestClient(app, client=("127.0.0.1", 50000)):
        assert app.state.support_proxy_client.is_closed is False
    assert app.state.support_proxy_client.is_closed is True


class BrokenUpstream(FakeUpstream):
    """Upstream that dies halfway through a streamed body."""

    async def aiter_raw(self):
        for chunk in self.chunks:
            self.consumed.append(chunk)
            yield chunk
        raise httpx.RemoteProtocolError("server closed the connection")


def test_service_proxy_survives_upstream_failure_mid_stream(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    client = FakeHttpClient(
        BrokenUpstream([b"chunk-one"], headers={"content-length": "9"})
    )
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=client
    )
    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    asyncio.run(
        middleware(
            http_scope(f"web.{DOMAIN}", cookie=f"rs_access={SESSION_TOKEN}"),
            make_receive(),
            send,
        )
    )

    starts = [m for m in sent if m["type"] == "http.response.start"]
    # The ASGI protocol allows exactly one response start; a second one means
    # the error handler tried to answer after the body was already streaming.
    assert len(starts) == 1


def auth_scope(body: bytes) -> dict:
    scope = http_scope(f"web.{DOMAIN}", path="/_router_support/auth")
    scope["method"] = "POST"
    return scope


def auth_receive(body: bytes):
    state = {"served": False}

    async def receive():
        if not state["served"]:
            state["served"] = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.sleep(0)
        return {"type": "http.disconnect"}

    return receive


async def post_auth(middleware, body: bytes) -> dict:
    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    await middleware(auth_scope(body), auth_receive(body), send)
    start = next(message for message in sent if message["type"] == "http.response.start")
    return {
        "status": start["status"],
        "headers": {
            key.decode().lower(): value.decode()
            for key, value in start["headers"]
        },
    }


def test_service_proxy_auth_endpoint_is_rate_limited(tmp_path):
    """The service subdomains must not be a second unlimited login door."""
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    middleware = SupportProxyMiddleware(
        UnreachableApp(),
        database,
        configured,
        client=FakeHttpClient(FakeUpstream([])),
        login_limiter=LoginAttemptLimiter(),
    )
    body = json.dumps({"token": "not-a-session-token"}).encode()

    async def attempt():
        return await post_auth(middleware, body)

    results = [asyncio.run(attempt()) for _ in range(6)]
    assert [result["status"] for result in results[:5]] == [401] * 5
    assert results[5]["status"] == 429
    assert int(results[5]["headers"]["retry-after"]) > 0


def test_service_proxy_auth_success_resets_the_counter(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    session_row(database, configured)
    middleware = SupportProxyMiddleware(
        UnreachableApp(),
        database,
        configured,
        client=FakeHttpClient(FakeUpstream([])),
        login_limiter=LoginAttemptLimiter(),
    )
    wrong = json.dumps({"token": "nope"}).encode()
    right = json.dumps({"token": SESSION_TOKEN}).encode()

    async def attempt(payload):
        return (await post_auth(middleware, payload))["status"]

    for _ in range(4):
        asyncio.run(attempt(wrong))
    # A correct token in between clears the failures recorded so far.
    assert asyncio.run(attempt(right)) == 200
    assert asyncio.run(attempt(wrong)) == 401


def test_service_proxy_never_dials_an_unusable_service_port(tmp_path):
    configured = settings(tmp_path)
    database = Database(configured.database_path)
    database.initialize()
    # A privileged port must not be reachable through the proxy.
    session_row(database, configured, web_port=80)
    client = FakeHttpClient(FakeUpstream([b"should not be sent"]))
    middleware = SupportProxyMiddleware(
        UnreachableApp(), database, configured, client=client
    )
    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    asyncio.run(
        middleware(
            http_scope(f"web.{DOMAIN}", cookie=f"rs_access={SESSION_TOKEN}"),
            make_receive(),
            send,
        )
    )

    start = next(message for message in sent if message["type"] == "http.response.start")
    assert start["status"] == 502
    assert client.calls == []


def test_parallel_services_keep_each_browser_on_its_own_router(tmp_path):
    settings_object = settings(tmp_path)
    app = create_app(settings_object)
    base = f"https://web.{DOMAIN}"
    with TestClient(app, base_url=base, client=("127.0.0.1", 50000)) as browser:
        db = app.state.database
        session_row(db, settings_object)
        with db.connect() as conn:
            conn.execute("""INSERT INTO routers(uuid,name,ssh_port,public_key,token_digest,created_at,last_seen)
                SELECT 'second','router-2',22002,public_key,token_digest,created_at,last_seen FROM routers WHERE id=1""")
            conn.execute("""INSERT INTO support_sessions(router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
                SELECT 2,started_at,expires_at,status,?,31011,31012,31013 FROM support_sessions WHERE id=1""",
                (token_digest("second-test-session",settings_object.device_token_pepper),))
        url="/_router_support/auth"
        assert browser.post(url,json={"token":SESSION_TOKEN}).status_code==200
        assert browser.post(url,json={"token":"second-test-session"}).status_code==409
        other=TestClient(app,base_url=base,client=("127.0.0.1",50001))
        assert other.post(url,json={"token":"second-test-session"}).status_code==200
        assert other.post(url,json={"token":SESSION_TOKEN}).status_code==409
        other.close()
