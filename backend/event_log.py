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
            ((created_at, level.upper(), category, uuid, message[:2000])
             for level, category, message, uuid in events),
        )
        connection.execute(
            """DELETE FROM event_logs WHERE id <=
               (SELECT id FROM event_logs ORDER BY id DESC LIMIT 1 OFFSET 5000)"""
        )
    for level, category, message, uuid in events:
        log_method = getattr(logger, level.lower(), logger.info)
        log_method("router event category=%s router_uuid=%s message=%s",
                   category, uuid or "-", message)
