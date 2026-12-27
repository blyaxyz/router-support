"""Sample connection states and keep a month of transitions plus the last preceding state."""

import json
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


def tunnel_signature(item):
    phase = item.get("phase")
    if phase in ("running", "waiting"):
        phase = "client"
    return phase, item.get("reason"), item.get("port")


def monitor(manager):
    now = datetime.now(UTC).replace(microsecond=0)
    threshold = now - timedelta(seconds=manager.settings.heartbeat_timeout_seconds)
    with manager.database.connect() as db:
        rows = db.execute(
            "SELECT EXISTS(SELECT 1 FROM ssh_checks WHERE router_id=r.id AND ok=0 AND stamp>unixepoch()-90) ssh_failed,r.id, r.uuid, r.name, r.ssh_port, r.last_seen, r.tunnel_diag, a.id AS event_id, a.tunnel_diag AS recorded, a.status FROM routers r "
            + LATEST
        ).fetchall()
    tunnel_events = []
    changes = []
    details = []
    for row in rows:
        status = classify(
            row["last_seen"],
            threshold,
            not row["ssh_failed"] and manager.tunnel_is_listening(row["ssh_port"]),
        )
        if status == "degraded" and row["tunnel_diag"] and row["tunnel_diag"] != row["recorded"]:
            report = json.loads(row["tunnel_diag"])
            previous = json.loads(row["recorded"] or "{}")
            # A retry counter alone is not a new problem.
            if tunnel_signature(report) != tunnel_signature(previous) or report[
                "restarts"
            ] > previous.get("restarts", 0):
                tunnel_events.append(
                    (
                        "warning",
                        "ssh_tunnel",
                        f"phase={report['phase']}, reason={report['reason']}, port={report['port']}, "
                        f"expected={row['ssh_port']}, attempts={report['attempts']}, restarts={report['restarts']}",
                        row["uuid"],
                    )
                )
        if status != row["status"]:
            changes.append((row, status))
        elif status == "degraded" and row["tunnel_diag"] and row["tunnel_diag"] != row["recorded"]:
            details.append((row["tunnel_diag"], row["event_id"], row["id"]))
    if not changes and not details:
        return
    with manager.database.connect() as db:
        # A specific SSH error may arrive after the initial loss of the listener.
        db.executemany(
            "UPDATE availability SET tunnel_diag=? WHERE id=? AND router_id=? AND status='degraded'",
            details,
        )
        for row, status in changes:
            db.execute(
                """INSERT INTO availability(router_id, status, observed_at, tunnel_diag)
                   SELECT id, ?, ?, ? FROM routers WHERE id=?""",
                (
                    status,
                    now.isoformat(),
                    row["tunnel_diag"] if status == "degraded" else None,
                    row["id"],
                ),
            )
            db.execute(
                """DELETE FROM availability WHERE router_id=? AND id < (SELECT max(id) FROM availability WHERE router_id=? AND observed_at<?)""",
                (row["id"], row["id"], (now - timedelta(days=31)).isoformat()),
            )
    if not changes and not tunnel_events:
        return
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
        ]
        + tunnel_events,
    )
