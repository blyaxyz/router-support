from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator


SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    firmware TEXT NOT NULL DEFAULT '',
    ram_mb INTEGER,
    mac_address TEXT NOT NULL DEFAULT '',
    ssh_port INTEGER NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    router_ssh_host_key TEXT NOT NULL DEFAULT '',
    token_digest TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    public_ip TEXT NOT NULL DEFAULT '',
    ip_country TEXT NOT NULL DEFAULT '',
    ip_region TEXT NOT NULL DEFAULT '',
    ip_city TEXT NOT NULL DEFAULT '',
    ip_isp TEXT NOT NULL DEFAULT '',
    ip_asn TEXT NOT NULL DEFAULT '',
    ip_lookup_at TEXT,
    agent_version TEXT NOT NULL DEFAULT '',
    agent_protocol INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS availability (
    id INTEGER PRIMARY KEY,
    router_id INTEGER NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_availability_router ON availability(router_id, id);

CREATE TABLE IF NOT EXISTS services (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    local_port INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    UNIQUE(router_id, name)
);

CREATE INDEX IF NOT EXISTS idx_routers_last_seen ON routers(last_seen);

CREATE TABLE IF NOT EXISTS support_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL,
    token_digest TEXT NOT NULL,
    process_pid INTEGER,
    web_port INTEGER NOT NULL,
    v2raya_port INTEGER NOT NULL,
    nfqws2_port INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_sessions_router_status
ON support_sessions(router_id, status);

-- The support proxy resolves a session by its token on every request for a
-- service page (one per asset), so it needs the active-and-unexpired rows
-- without scanning the whole, never-pruned sessions table.
CREATE INDEX IF NOT EXISTS idx_support_sessions_status_expires
ON support_sessions(status, expires_at);

CREATE TABLE IF NOT EXISTS event_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    router_uuid TEXT,
    message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_event_logs_created_at ON event_logs(created_at);

CREATE TABLE IF NOT EXISTS pending_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    trusted INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    firmware TEXT NOT NULL DEFAULT '',
    ram_mb INTEGER,
    mac_address TEXT NOT NULL DEFAULT '',
    public_key TEXT NOT NULL DEFAULT '',
    router_ssh_host_key TEXT NOT NULL DEFAULT '',
    token_digest TEXT NOT NULL,
    preferred_ssh_port INTEGER,
    notes TEXT NOT NULL DEFAULT '',
    public_ip TEXT NOT NULL DEFAULT '',
    agent_protocol INTEGER NOT NULL DEFAULT 0,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_pending_connections_status_last_seen
ON pending_connections(status, last_seen);
"""


class Database:
    def __init__(self, path: Path):
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as connection:
            connection.executescript(SCHEMA)
            connection.executescript(Path(__file__).with_name("operations.sql").read_text())
            additions = {
                "ssh_checks": {"last_success": "INTEGER DEFAULT 0"},
                "tasks": {
                    "deadline": "INTEGER DEFAULT 0",
                    "period": "INTEGER DEFAULT 0",
                    "remaining": "INTEGER DEFAULT 0",
                    "secret": "BLOB",
                    "previous": "TEXT DEFAULT ''",
                    "progress": "INTEGER DEFAULT 0",
                },
                "clients": {
                    key: "TEXT DEFAULT ''"
                    for key in ("contacts", "sites", "priority", "reminder", "instructions")
                },
                "cases": {
                    "priority": "TEXT DEFAULT 'normal'",
                    "state": "TEXT DEFAULT 'closed'",
                    "assignee": "TEXT DEFAULT ''",
                    "result": "TEXT DEFAULT ''",
                    "updated": "INTEGER",
                    "router_uuid": "TEXT REFERENCES routers(uuid) ON UPDATE CASCADE ON DELETE SET NULL",
                    "session_id": "INTEGER REFERENCES support_sessions(id) ON DELETE SET NULL",
                },
                "reports": {"summary": "TEXT"},
                "support_sessions": {"end_reason": "TEXT DEFAULT ''"},
            }
            for table, fields in additions.items():
                existing = {
                    row["name"] for row in connection.execute(f"PRAGMA table_info({table})")
                }
                for col, definition in fields.items():
                    if col not in existing:
                        connection.execute(f"ALTER TABLE {table} ADD COLUMN {col} {definition}")
            snapshot_columns = {
                row["name"] for row in connection.execute("PRAGMA table_info(snapshots)")
            }
            if "source_uuid" not in snapshot_columns:
                connection.execute("ALTER TABLE snapshots ADD COLUMN source_uuid TEXT")
            # Freeze the original vault context before an enrolment can change the UUID.
            connection.execute("""UPDATE snapshots SET source_uuid=(
                SELECT uuid FROM routers WHERE routers.id=snapshots.router_id
            ) WHERE source_uuid IS NULL""")
            columns = {
                row["name"] for row in connection.execute("PRAGMA table_info(routers)").fetchall()
            }
            if "router_ssh_host_key" not in columns:
                connection.execute(
                    "ALTER TABLE routers ADD COLUMN router_ssh_host_key TEXT NOT NULL DEFAULT ''"
                )
            if "mac_address" not in columns:
                connection.execute(
                    "ALTER TABLE routers ADD COLUMN mac_address TEXT NOT NULL DEFAULT ''"
                )
            migrations = {
                "notes": "TEXT NOT NULL DEFAULT ''",
                "public_ip": "TEXT NOT NULL DEFAULT ''",
                "ip_country": "TEXT NOT NULL DEFAULT ''",
                "ip_region": "TEXT NOT NULL DEFAULT ''",
                "ip_city": "TEXT NOT NULL DEFAULT ''",
                "ip_isp": "TEXT NOT NULL DEFAULT ''",
                "ip_asn": "TEXT NOT NULL DEFAULT ''",
                "ip_lookup_at": "TEXT",
                "agent_protocol": "INTEGER NOT NULL DEFAULT 0",
                "agent_version": "TEXT NOT NULL DEFAULT ''",
                "hardware": "TEXT",
                "tunnel_diag": "TEXT",
            }
            for column, definition in migrations.items():
                if column not in columns:
                    connection.execute(f"ALTER TABLE routers ADD COLUMN {column} {definition}")
            if not any(
                row["name"] == "tunnel_diag"
                for row in connection.execute("PRAGMA table_info(availability)")
            ):
                connection.execute("ALTER TABLE availability ADD COLUMN tunnel_diag TEXT")
            session_columns = {
                row["name"]
                for row in connection.execute("PRAGMA table_info(support_sessions)").fetchall()
            }
            if "luci_port" in session_columns and "web_port" not in session_columns:
                connection.execute(
                    "ALTER TABLE support_sessions RENAME COLUMN luci_port TO web_port"
                )
            if "app_port" in session_columns and "nfqws2_port" not in session_columns:
                connection.execute(
                    "ALTER TABLE support_sessions RENAME COLUMN app_port TO nfqws2_port"
                )

            # Service names describe ports, not a particular package. Existing
            # routers are probed at support-session start and these flags are
            # refreshed before links are returned.
            connection.execute(
                "UPDATE OR IGNORE services SET name = 'web', local_port = 80 WHERE name = 'luci'"
            )
            connection.execute("DELETE FROM services WHERE name = 'luci'")
            connection.execute("DELETE FROM services WHERE name = 'app'")
            connection.execute(
                "UPDATE services SET local_port = 80, enabled = 0 WHERE name = 'web'"
            )
            connection.execute(
                "UPDATE services SET local_port = 2017, enabled = 0 WHERE name = 'v2raya'"
            )
            connection.execute(
                "UPDATE services SET local_port = 8090, enabled = 0 WHERE name = 'nfqws2'"
            )
            for name, port in (("web", 80), ("v2raya", 2017), ("nfqws2", 8090)):
                connection.execute(
                    """INSERT OR IGNORE INTO services
                       (router_id, name, local_port, enabled)
                       SELECT id, ?, ?, 0 FROM routers""",
                    (name, port),
                )

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        try:
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
