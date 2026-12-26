from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from backend.auth import require_engineer


router = APIRouter(
    prefix="/api/logs",
    tags=["logs"],
    dependencies=[Depends(require_engineer)],
)


@router.get("")
def list_event_logs(request: Request, limit: int = Query(default=200, ge=1, le=500)):
    with request.app.state.database.connect() as connection:
        rows = connection.execute(
            """SELECT id, created_at, level, category, router_uuid, message
               FROM event_logs ORDER BY id DESC LIMIT ?""",
            (limit,),
        ).fetchall()
    return [dict(row) for row in reversed(rows)]


@router.get("/search")
def search_events(
    request: Request,
    q: str = Query("", max_length=160),
    device: str = Query("", max_length=64),
    category: str = Query("", max_length=64),
    cause: str = Query("", pattern=r"^[a-z_]{0,32}$"),
    level: Literal["INFO", "WARNING", "ERROR", "issues", ""] = "",
    start: int | None = Query(None, ge=0, le=253402300799),
    end: int | None = Query(None, ge=0, le=253402300799),
    session: int | None = Query(None, ge=1, le=2**63 - 1),
    snapshot: int | None = Query(None, ge=0, le=2**63 - 1),
    focus: int | None = Query(None, ge=1, le=2**63 - 1),
    after: int | None = Query(None, ge=0, le=2**63 - 1),
    offset: int = Query(0, ge=0, le=5000),
    limit: int = Query(50, ge=1, le=200),
    order: Literal["asc", "desc"] = "desc",
):
    """Keep the original /logs response intact for older panels."""
    if start is not None and end is not None and start > end:
        raise HTTPException(422, "Начало периода позже окончания")
    source = " FROM event_logs e LEFT JOIN routers r ON r.uuid=e.router_uuid WHERE 1=1"
    params = []
    if device == "system":
        source += " AND e.router_uuid IS NULL"
    elif device:
        source += " AND e.router_uuid=?"
        params.append(device)
    if category:
        source += " AND e.category=?"
        params.append(category)
    if cause:
        source += " AND e.category='ssh_tunnel' AND instr(e.message, ?) > 0"
        params.append(f"reason={cause},")
    for bound, operator in [(start, ">="), (end, "<=")]:
        if bound is not None:
            source += f" AND e.created_at {operator} ?"
            params.append(datetime.fromtimestamp(bound, UTC).isoformat())
    if re.fullmatch(r"#[0-9]{1,19}", q.strip()):
        source += " AND CAST(e.id AS TEXT)=?"
        params.append(q.strip()[1:])
    elif q.strip():
        source += """ AND instr(fold(e.message || ' ' || coalesce(e.router_uuid,'') || ' ' ||
                        coalesce(r.name,'') || ' ' || e.category || ' #' || e.id), ?) > 0"""
        params.append(q.strip().casefold())
    if session is not None:
        source += " AND same_session(e.message)"
    severity = ""
    if level == "issues":
        severity = " AND e.level IN ('WARNING','ERROR')"
    elif level:
        severity = " AND e.level=?"
    selected = params + ([level] if level and level != "issues" else [])
    with request.app.state.database.connect() as db:
        db.execute("BEGIN")
        db.create_function("fold", 1, str.casefold)
        if session is not None:
            exact = re.compile(rf"\bsession_id={session}\b")
            db.create_function("same_session", 1, lambda msg: bool(exact.search(msg)))
        if after is not None:
            count = db.execute(
                "SELECT COUNT(*)" + source + severity + " AND e.id>?", (*selected, after)
            ).fetchone()[0]
            return {"new": count}
        if snapshot is None:
            snapshot = db.execute("SELECT coalesce(max(id),0) FROM event_logs").fetchone()[0]
        counts = dict(
            db.execute(
                "SELECT e.level,count(*)" + source + " AND e.id<=? GROUP BY e.level",
                (*params, snapshot),
            )
        )
        total = (
            sum(counts.values())
            if not level
            else (
                counts.get("ERROR", 0) + counts.get("WARNING", 0)
                if level == "issues"
                else counts.get(level, 0)
            )
        )
        if focus is not None:
            relation = "<" if order == "asc" else ">"
            preceding = db.execute(
                "SELECT COUNT(*)" + source + severity + f" AND e.id<=? AND e.id{relation}?",
                (*selected, snapshot, focus),
            ).fetchone()[0]
            offset = preceding // limit * limit
        if offset >= total:
            offset = max(0, (total - 1) // limit * limit)
        direction = "ASC" if order == "asc" else "DESC"
        rows = db.execute(
            "SELECT e.*,r.name AS router_name"
            + source
            + severity
            + f" AND e.id<=? ORDER BY e.id {direction} LIMIT ? OFFSET ?",
            (*selected, snapshot, limit, offset),
        ).fetchall()
        devices = db.execute("""SELECT DISTINCT e.router_uuid AS uuid,r.name
            FROM event_logs e LEFT JOIN routers r ON r.uuid=e.router_uuid
            WHERE e.router_uuid IS NOT NULL ORDER BY r.name, e.router_uuid""").fetchall()
        categories = [
            r[0] for r in db.execute("SELECT DISTINCT category FROM event_logs ORDER BY category")
        ]
    return {
        "offset": offset,
        "items": [dict(r) for r in rows],
        "snapshot": snapshot,
        "total": total,
        "counts": counts,
        "devices": [dict(r) for r in devices],
        "categories": categories,
    }
