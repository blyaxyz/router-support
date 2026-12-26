"""Sample connection states and retain the latest 100 transitions per router."""

from datetime import UTC, datetime, timedelta

from backend.event_log import record_events


LATEST = """
LEFT JOIN availability a ON a.id = (
    SELECT id FROM availability WHERE router_id=r.id ORDER BY id DESC LIMIT 1
)
"""


def classify(last_seen, threshold, connected):
    if datetime.fromisoformat(last_seen) < threshold:
        return "offline"
    return "online" if connected else "degraded"


def monitor(manager):
    now = datetime.now(UTC).replace(microsecond=0)
    threshold = now - timedelta(seconds=manager.settings.heartbeat_timeout_seconds)
    with manager.database.connect() as db:
        rows = db.execute(
            "SELECT r.id, r.uuid, r.name, r.ssh_port, r.last_seen, a.status FROM routers r "
            + LATEST
        ).fetchall()
    changes = []
    for row in rows:
        status = classify(row["last_seen"], threshold, manager.tunnel_is_listening(row["ssh_port"]))
        if status != row["status"]:
            changes.append((row, status))
    if not changes:
        return
    with manager.database.connect() as db:
        for row, status in changes:
            db.execute(
                """INSERT INTO availability(router_id, status, observed_at)
                   SELECT id, ?, ? FROM routers WHERE id=?""",
                (status, now.isoformat(), row["id"]),
            )
            db.execute(
                """DELETE FROM availability WHERE router_id=? AND id <= (
                       SELECT id FROM availability WHERE router_id=? ORDER BY id DESC
                       LIMIT 1 OFFSET 100)""",
                (row["id"], row["id"]),
            )
    record_events(
        manager.database,
        [
            (
                "info" if status == "online" else "warning",
                "router_connection",
                f"{row['name']}: {row['status'] or 'unknown'} -> {status}, "
                f"last_seen={row['last_seen']}, reverse_port={row['ssh_port']}",
                row["uuid"],
            )
            for row, status in changes
        ],
    )
