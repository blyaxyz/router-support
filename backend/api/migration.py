"""Read-only progress for administrators. Transfer is only available from the VPS console."""

from fastapi import APIRouter, Depends, Request

from backend.auth import require_engineer

router = APIRouter(dependencies=[Depends(require_engineer)])


@router.get("/api/migration")
def migration_progress(request: Request):
    with request.app.state.database.connect() as db:
        rows = db.execute("""SELECT r.uuid,r.name,r.agent_protocol,r.agent_version,d.received_at,
                          d.router_id IS NOT NULL AS imported
                          FROM routers r LEFT JOIN migration_devices d ON d.router_id=r.id
                          ORDER BY r.name""").fetchall()
        busy = db.execute("SELECT COUNT(*) FROM support_sessions WHERE status='active'").fetchone()[
            0
        ]
        jobs = db.execute(
            "SELECT COUNT(*) FROM releases_queue WHERE status IN ('queued','installing','verifying')"
        ).fetchone()[0]
        jobs += db.execute(
            "SELECT COUNT(*) FROM tasks WHERE status IN ('queued','running','owner','waiting')"
        ).fetchone()[0]
    return {"devices": [dict(row) for row in rows], "sessions": busy, "jobs": jobs}
