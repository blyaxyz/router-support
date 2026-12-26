from __future__ import annotations

import logging
from datetime import UTC, datetime


logger = logging.getLogger("uvicorn.error")


def record_event(
    database,
    level: str,
    category: str,
    message: str,
    router_uuid: str | None = None,
) -> None:
    record_events(database, [(level, category, message, router_uuid)])


def record_events(database, events: list[tuple[str, str, str, str | None]]) -> None:
    """Commit a monitoring cycle in one transaction, trimming the log once."""
    created_at = datetime.now(UTC).replace(microsecond=0).isoformat()
    with database.connect() as connection:
        connection.executemany(
            """INSERT INTO event_logs
               (created_at, level, category, router_uuid, message)
               VALUES (?, ?, ?, ?, ?)""",
            (
                (created_at, level.upper(), category, uuid, message[:2000])
                for level, category, message, uuid in events
            ),
        )
        trim_events(connection)
    for level, category, message, uuid in events:
        log_method = getattr(logger, level.lower(), logger.info)
        log_method(
            "router event category=%s router_uuid=%s message=%s", category, uuid or "-", message
        )


def trim_events(connection):
    connection.execute(
        """DELETE FROM event_logs WHERE id <=
           (SELECT id FROM event_logs ORDER BY id DESC LIMIT 1 OFFSET 5000)"""
    )


def log_job(db, ident):
    # Use the caller's transaction so a rolled-back batch leaves no phantom jobs.
    db.execute(
        """INSERT INTO event_logs(created_at, level, category, router_uuid, message)
        SELECT ?, CASE WHEN q.status='failed' THEN 'ERROR'
                       WHEN q.status IN ('rollback','expired') THEN 'WARNING' ELSE 'INFO' END,
               'agent_update', r.uuid, q.detail || ' · ' || q.tag || ' · job_id=' || q.id ||
               ', status=' || q.status || ', actor=' || q.actor
        FROM releases_queue q JOIN routers r ON r.id=q.router_id WHERE q.id=?""",
        (datetime.now(UTC).replace(microsecond=0).isoformat(), ident),
    )
    trim_events(db)
