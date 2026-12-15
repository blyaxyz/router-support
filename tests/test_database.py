"""Schema guarantees the support API depends on."""
from __future__ import annotations

from pathlib import Path

from backend.database import Database

PROXY_LOOKUP = (
    "SELECT id FROM support_sessions WHERE status = 'active' AND expires_at > ?"
)


def session_indexes(database: Database) -> set[str]:
    with database.connect() as connection:
        return {
            row["name"]
            for row in connection.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type = 'index' AND tbl_name = 'support_sessions'"
            ).fetchall()
        }


def test_proxy_session_lookup_is_indexed(tmp_path: Path):
    """Every service asset resolves a session; a scan would scale with history."""
    database = Database(tmp_path / "index.db")
    database.initialize()

    assert "idx_support_sessions_status_expires" in session_indexes(database)
    with database.connect() as connection:
        plan = " ".join(
            row[3]
            for row in connection.execute(
                "EXPLAIN QUERY PLAN " + PROXY_LOOKUP, ("2026-01-01",)
            ).fetchall()
        )

    assert "SCAN support_sessions" not in plan
    assert "idx_support_sessions_status_expires" in plan


def test_existing_database_gains_the_index_on_upgrade(tmp_path: Path):
    """A database created before the index existed must pick it up at startup."""
    database = Database(tmp_path / "upgrade.db")
    database.initialize()
    with database.connect() as connection:
        connection.execute("DROP INDEX idx_support_sessions_status_expires")

    database.initialize()

    assert "idx_support_sessions_status_expires" in session_indexes(database)
