from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from backend.auth import require_engineer
from backend.event_log import record_event
from backend.schemas import SupportSessionResponse
from backend.services.maintenance import snapshot

router = APIRouter(tags=["support"], dependencies=[Depends(require_engineer)])


@router.post(
    "/api/routers/{router_uuid}/support/start",
    response_model=SupportSessionResponse,
)
def start_support(router_uuid: str, request: Request):
    manager = request.app.state.session_manager
    actor = request.state.actor
    session = manager.start(router_uuid, actor=actor)
    try:
        snapshot(manager, router_uuid, actor["name"], "Перед началом поддержки")
    except HTTPException as error:
        # Keep the terminal usable even on devices missing tar or standard UCI files.
        session.backup_warning = "Автокопия не создана. Проверьте конфигурацию перед изменениями."
        record_event(manager.database, "warning", "backup", str(error.detail), router_uuid)
    return session


@router.post("/api/sessions/{session_id}/stop")
def stop_support(session_id: int, request: Request):
    request.app.state.session_manager.stop(
        session_id, reason="Завершил " + request.state.actor["name"]
    )
    return {"status": "stopped"}


@router.get("/api/sessions/active")
def list_active_sessions(request: Request):
    with request.app.state.database.connect() as connection:
        rows = connection.execute(
            """SELECT s.id, r.uuid, r.name, s.started_at, s.expires_at, s.status, o.actor
               FROM support_sessions s
               JOIN routers r ON r.id = s.router_id LEFT JOIN support_owners o ON o.session_id=s.id
               WHERE s.status = 'active' AND s.expires_at > ?
               ORDER BY s.id DESC""",
            (datetime.now(UTC).isoformat(),),
        ).fetchall()
    scope = request.state.actor["scope"]
    return [dict(row) for row in rows if not scope or row["uuid"] == scope]


@router.get("/api/sessions")
def list_sessions(
    request: Request,
    page: int | None = Query(None, ge=1),
    size: int = Query(10, ge=1, le=50),
    status: Literal["", "stopped", "failed"] = "",
    q: str = Query("", max_length=128),
    snapshot: int | None = Query(None, ge=0, le=2**63 - 1),
):
    scope = request.state.actor["scope"]
    now = datetime.now(UTC).isoformat()
    columns = """SELECT s.id, r.uuid, r.name, s.started_at, s.ended_at, s.expires_at, o.actor, s.end_reason,
                 CASE WHEN s.status='active' AND s.expires_at<=:now
                      THEN 'stopped' ELSE s.status END AS status"""
    source = " FROM support_sessions s JOIN routers r ON r.id=s.router_id LEFT JOIN support_owners o ON o.session_id=s.id WHERE 1=1"
    params = {"now": now}
    if scope:
        source += " AND r.uuid=:scope"
        params["scope"] = scope
    with request.app.state.database.connect() as db:
        # Older panels consume the combined list directly.
        if page is None:
            rows = db.execute(columns + source + " ORDER BY s.id DESC LIMIT 100", params)
            return [dict(row) for row in rows]
        db.execute("BEGIN")
        active = db.execute(
            columns + source + " AND s.status='active' AND s.expires_at>:now ORDER BY s.id DESC",
            params,
        ).fetchall()
        source += " AND (s.status!='active' OR s.expires_at<=:now)"
        if status == "failed":
            source += " AND s.status='failed'"
        elif status == "stopped":
            source += " AND s.status IN ('stopped','active')"
        term = q.strip().casefold()
        if term:
            if term.startswith("#") and term[1:].isdigit():
                source += " AND CAST(s.id AS TEXT)=:number"
                params["number"] = term[1:]
            else:
                db.create_function("fold", 1, str.casefold)
                source += " AND (instr(fold(r.name),:term)>0 OR instr(lower(r.uuid),:term)>0 OR instr(fold(coalesce(o.actor,'')),:term)>0 OR CAST(s.id AS TEXT)=:term)"
                params["term"] = term
        if snapshot is not None:
            source += " AND s.id<=:snapshot"
            params["snapshot"] = snapshot
        total, head = db.execute(
            "SELECT COUNT(*),coalesce(MAX(s.id),0)" + source, params
        ).fetchone()
        pages = max(1, (total + size - 1) // size)
        page = min(page, pages)
        params.update(size=size, offset=(page - 1) * size)
        rows = db.execute(
            columns + source + " ORDER BY s.id DESC LIMIT :size OFFSET :offset", params
        ).fetchall()
    return {
        "active": [dict(row) for row in active],
        "items": [dict(row) for row in rows],
        "page": page,
        "pages": pages,
        "total": total,
        "snapshot": head,
    }


@router.post("/api/sessions/{session_id}/extend")
def extend_support(session_id: int, request: Request):
    now = datetime.now(UTC)
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            """SELECT s.expires_at,o.deadline,e.consent,e.approved FROM support_sessions s
            JOIN support_owners o ON o.session_id=s.id LEFT JOIN equipment e ON e.router_id=s.router_id
            WHERE s.id=? AND o.actor=? AND s.status='active' AND s.expires_at>?""",
            (session_id, request.state.actor["name"], now.isoformat()),
        ).fetchone()
        if not row:
            raise HTTPException(409, "Нет своей активной сессии")
        if row["consent"] and (row["approved"] or 0) <= now.timestamp():
            raise HTTPException(409, "Попросите владельца повторить router-support approve")
        end = now + timedelta(seconds=request.app.state.settings.support_session_seconds)
        for deadline in (row["deadline"], request.state.actor["expires"]):
            if deadline:
                end = min(end, datetime.fromtimestamp(deadline, UTC))
        if end <= datetime.fromisoformat(row["expires_at"]):
            raise HTTPException(409, "Достигнут срок доступа")
        db.execute(
            "UPDATE support_sessions SET expires_at=? WHERE id=?", (end.isoformat(), session_id)
        )
    return {"expires_at": end}
