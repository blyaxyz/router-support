"""Guards around creating a support session."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from ipaddress import IPv4Network
from pathlib import Path

import pytest
from fastapi import HTTPException

from backend.config import Settings
from backend.database import Database
from backend.services.session_manager import SessionManager

UUID = "123e4567-e89b-12d3-a456-426614174000"


def manager(tmp_path: Path) -> tuple[SessionManager, Database]:
    configured = Settings(
        database_path=tmp_path / "start-test.db",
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
    database = Database(configured.database_path)
    database.initialize()
    now = datetime.now(UTC).replace(microsecond=0)
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO routers
               (uuid, name, ssh_port, public_key, token_digest, created_at, last_seen)
               VALUES (?, 'router-1', 22001, 'pubkey', 'digest', ?, ?)""",
            (UUID, now.isoformat(), now.isoformat()),
        )
    return SessionManager(database, configured), database


@pytest.fixture
def skip_side_effects(monkeypatch):
    """Keep start() from reaching ssh while still exercising its guards."""
    monkeypatch.setattr(
        SessionManager, "tunnel_is_listening", staticmethod(lambda port: True)
    )
    monkeypatch.setattr(
        SessionManager, "_write_known_host", lambda self, port, key: None
    )


def test_start_is_rejected_when_a_session_appears_during_the_service_probe(
    tmp_path, monkeypatch, skip_side_effects
):
    """The probe is slow and runs outside the transaction; the re-check must win.

    Without it two engineers starting support at the same time would both pass
    the first check and leave a second session holding the same local ports.
    """
    session_manager, database = manager(tmp_path)

    def probe_and_steal_the_slot(_self, ssh_port: int) -> dict:
        with database.connect() as connection:
            connection.execute(
                """INSERT INTO support_sessions
                   (router_id, started_at, expires_at, status, token_digest,
                    web_port, v2raya_port, nfqws2_port)
                   VALUES (1, 'now', 'later', 'active', 'digest', 31001, 31002, 31003)"""
            )
        return {}

    monkeypatch.setattr(
        SessionManager, "_probe_router_services", probe_and_steal_the_slot
    )

    with pytest.raises(HTTPException) as error:
        session_manager.start(UUID)

    assert error.value.status_code == 409
    with database.connect() as connection:
        active = connection.execute(
            "SELECT count(*) AS n FROM support_sessions WHERE status = 'active'"
        ).fetchone()["n"]
    assert active == 1


def test_start_refuses_a_router_whose_heartbeat_is_stale(tmp_path, skip_side_effects):
    session_manager, database = manager(tmp_path)
    stale = (datetime.now(UTC) - timedelta(hours=2)).replace(microsecond=0)
    with database.connect() as connection:
        connection.execute(
            "UPDATE routers SET last_seen = ? WHERE uuid = ?", (stale.isoformat(), UUID)
        )

    with pytest.raises(HTTPException) as error:
        session_manager.start(UUID)

    assert error.value.status_code == 409


def test_start_refuses_a_second_router_while_fixed_service_host_is_in_use(
    tmp_path, skip_side_effects
):
    """Fixed TLS service names share one cookie and must never cross-route tabs."""
    session_manager, database = manager(tmp_path)
    now = datetime.now(UTC).replace(microsecond=0).isoformat()
    second_uuid = "223e4567-e89b-12d3-a456-426614174000"
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO routers
               (uuid, name, ssh_port, public_key, token_digest, created_at, last_seen)
               VALUES (?, 'router-2', 22002, 'pubkey2', 'digest2', ?, ?)""",
            (second_uuid, now, now),
        )
        connection.execute(
            """INSERT INTO support_sessions
               (router_id, started_at, expires_at, status, token_digest,
                web_port, v2raya_port, nfqws2_port)
               VALUES (1, ?, 'later', 'active', 'session-digest', 31011, 31012, 31013)""",
            (now,),
        )

    with pytest.raises(HTTPException) as error:
        session_manager.start(second_uuid)

    assert error.value.status_code == 409
    assert "another router" in error.value.detail
