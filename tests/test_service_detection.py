import sqlite3
from pathlib import Path
from types import SimpleNamespace

from backend.database import Database
from backend.services.session_manager import SessionManager
from tests.test_api import settings


def test_probe_detects_only_listening_router_services(tmp_path: Path, monkeypatch):
    manager = SessionManager(Database(tmp_path / "probe.db"), settings(tmp_path))
    tcp_rows = """\
  sl  local_address rem_address   st
   0: 00000000:0050 00000000:0000 0A
   1: 0100007F:07E1 00000000:0000 01
   2: 00000000:1F9A 00000000:0000 0A
"""

    monkeypatch.setattr(
        "backend.services.session_manager.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0, stdout=tcp_rows, stderr=""
        ),
    )

    assert manager._probe_router_services(22001) == {"web", "nfqws2"}


def test_database_migrates_legacy_service_names_and_ports(tmp_path: Path):
    database_path = tmp_path / "legacy.db"
    database = Database(database_path)
    database.initialize()
    with database.connect() as current:
        current.execute(
            """INSERT INTO routers
               (id, uuid, name, model, firmware, ram_mb, mac_address, ssh_port,
                public_key, router_ssh_host_key, token_digest, created_at, last_seen)
               VALUES (1, 'legacy-uuid', 'legacy', '', '', 64, '', 22001,
                       'ssh-ed25519 key', '', 'digest', '2026-01-01', '2026-01-01')"""
        )
    connection = sqlite3.connect(database_path)
    connection.executescript(
        """
        ALTER TABLE support_sessions RENAME COLUMN web_port TO luci_port;
        ALTER TABLE support_sessions RENAME COLUMN nfqws2_port TO app_port;
        INSERT INTO services (router_id, name, local_port, enabled)
            VALUES (1, 'luci', 80, 1), (1, 'v2raya', 2017, 1),
                   (1, 'app', 2018, 1);
        """
    )
    connection.close()

    database = Database(database_path)
    database.initialize()

    with database.connect() as migrated:
        columns = {
            row["name"] for row in migrated.execute(
                "PRAGMA table_info(support_sessions)"
            )
        }
        services = {
            (row["name"], row["local_port"], row["enabled"])
            for row in migrated.execute(
                "SELECT name, local_port, enabled FROM services WHERE router_id = 1"
            )
        }

    assert "web_port" in columns and "luci_port" not in columns
    assert "nfqws2_port" in columns and "app_port" not in columns
    assert services == {
        ("web", 80, 0),
        ("v2raya", 2017, 0),
        ("nfqws2", 8090, 0),
    }
