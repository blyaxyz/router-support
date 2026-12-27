"""The panel and the API must agree on every URL they share.

These checks are mechanical on purpose: a typo or a renamed route in either
place only shows up at runtime, and /api/auth/logout once existed on the server
while no part of the interface ever called it.
"""

from __future__ import annotations

import re
from ipaddress import IPv4Network
from pathlib import Path

from backend.config import Settings
from backend.main import create_app

FRONTEND_DIR = Path(__file__).resolve().parents[1] / "frontend"


def settings(tmp_path: Path) -> Settings:
    return Settings(
        database_path=tmp_path / "contract.db",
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


def normalize(path: str) -> str:
    """Collapse template holes and route parameters into one shape."""
    path = re.sub(r"\$\{[^}]*\}", "{}", path)
    return re.sub(r"\{[^}]*\}", "{}", path)


def iter_routes(app):
    """Yield every route, including the ones hidden inside included routers.

    This FastAPI version wraps each include_router() call in a container that
    has no .path of its own, so app.routes alone would look empty.
    """
    for route in app.routes:
        if hasattr(route, "path"):
            yield route
        original = getattr(route, "original_router", None)
        for subroute in getattr(original, "routes", None) or []:
            if hasattr(subroute, "path"):
                yield subroute


def server_paths(tmp_path: Path) -> set[str]:
    app = create_app(settings(tmp_path))
    return {normalize(route.path) for route in iter_routes(app)}


def frontend_paths() -> set[str]:
    sources = "\n".join(
        (FRONTEND_DIR / name).read_text()
        for name in ("app.js", "operations.js", "server.js", "overview.js", "desk.js", "journal.js", "support.js", "updates.js", "workspace.js", "login.js")
    )
    found = set()
    # fetch('/api/...'), fetch(`/api/${x}/y`) and the WebSocket constructor.
    for match in re.finditer(r"(?:fetch|api|xhr.open)\(\s*[`'\"](/[^`'\"]*)", sources):
        found.add(match.group(1))
    for match in re.finditer(r"new WebSocket\(\s*[`'\"](\w+://[^`'\"]*)", sources):
        found.add(match.group(1).split("${", 1)[-1])
    return {normalize(path.split("?", 1)[0]) for path in found}


def test_every_frontend_url_exists_on_the_server(tmp_path: Path):
    known = server_paths(tmp_path)
    missing = sorted(path for path in frontend_paths() if path not in known)
    assert missing == []


def test_session_revocation_is_reachable_from_the_panel():
    """The engineer cookie lives twelve hours, so logout must be wired up."""
    sources = "\n".join(
        (FRONTEND_DIR / name).read_text()
        for name in ("app.js", "operations.js", "server.js", "overview.js", "desk.js", "journal.js", "support.js", "updates.js", "workspace.js", "login.js")
    )
    assert "/api/auth/logout" in sources
    assert 'id="logout"' in (FRONTEND_DIR / "index.html").read_text()
