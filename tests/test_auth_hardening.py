"""Credentials are attacker controlled, so comparing them must never raise."""
from __future__ import annotations

import asyncio
from ipaddress import IPv4Network
from pathlib import Path

from fastapi.testclient import TestClient

from backend.auth import issue_engineer_cookie, valid_engineer_cookie
from backend.config import Settings
from backend.main import create_app
from backend.security import secrets_match

# latin-1 is how a raw header byte lands in a str when it is not UTF-8.
NON_ASCII = "\u043f\u0440\u0438\u0432\u0435\u0442"


def settings(tmp_path: Path) -> Settings:
    return Settings(
        database_path=tmp_path / "auth-test.db",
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
        public_base_domain="support.example.test",
        support_session_seconds=3600,
        heartbeat_timeout_seconds=90,
        panel_allowed_networks=(IPv4Network("0.0.0.0/0"),),
        ip_lookup_url="",
    )


def test_secrets_match_rejects_non_ascii_without_raising():
    assert secrets_match(NON_ASCII, "engineer-test-token") is False
    assert secrets_match("engineer-test-token", "engineer-test-token") is True
    assert secrets_match("", "engineer-test-token") is False


def test_non_ascii_engineer_cookie_is_rejected_instead_of_raising(tmp_path):
    configured = settings(tmp_path)

    assert valid_engineer_cookie(f"9999999999.{NON_ASCII}", configured) is False
    assert valid_engineer_cookie(issue_engineer_cookie(configured), configured) is True


def asgi_status(app, path: str, headers: list, body: bytes = b"") -> int:
    """Drive one raw ASGI request; uvicorn hands headers over as bytes.

    httpx refuses to send a non-ASCII header value, so the request is built the
    way the server actually receives it.
    """
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "GET" if not body else "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 50000),
        "server": ("support.example.test", 80),
    }
    state = {"served": False}
    sent: list[dict] = []

    async def receive():
        if not state["served"]:
            state["served"] = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.sleep(0)
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    start = next(m for m in sent if m["type"] == "http.response.start")
    return start["status"]


def test_non_ascii_bearer_token_is_denied_over_http(tmp_path: Path):
    """An unauthenticated request must not be able to trigger a 500."""
    (tmp_path / "support_key.pub").write_text("ssh-ed25519 " + "C" * 48)
    headers = [
        (b"host", b"support.example.test"),
        (b"authorization", b"Bearer " + NON_ASCII.encode("utf-8")),
    ]
    with TestClient(
        create_app(settings(tmp_path)), client=("127.0.0.1", 50000)
    ) as client:
        status = asgi_status(client.app, "/api/sessions", headers)

    # 403 is the correct denial; a TypeError would surface as 500.
    assert status == 403


def test_non_ascii_registration_token_is_rejected(tmp_path: Path):
    (tmp_path / "support_key.pub").write_text("ssh-ed25519 " + "C" * 48)
    # A valid body, so the request really reaches the bearer token check.
    body = (
        b'{"uuid": "123e4567-e89b-12d3-a456-426614174000", "hostname": "r",'
        b' "public_key": "ssh-ed25519 ' + b"C" * 48 + b'"}'
    )
    headers = [
        (b"host", b"support.example.test"),
        (b"authorization", b"Bearer " + NON_ASCII.encode("utf-8")),
        (b"content-type", b"application/json"),
    ]
    with TestClient(
        create_app(settings(tmp_path)), client=("127.0.0.1", 50000)
    ) as client:
        status = asgi_status(client.app, "/api/routers/register", headers, body)

    assert status == 401


def test_engineer_and_service_login_limiters_are_isolated(tmp_path: Path):
    configured = settings(tmp_path)
    (tmp_path / "support_key.pub").write_text("ssh-ed25519 " + "C" * 48)
    app = create_app(configured)

    assert app.state.login_attempt_limiter is not app.state.support_login_attempt_limiter
    app.state.login_attempt_limiter.record_failure("203.0.113.10", now=1.0)
    app.state.support_login_attempt_limiter.record_success("203.0.113.10")
    assert len(app.state.login_attempt_limiter._failures["203.0.113.10"]) == 1
