from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request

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
    request.app.state.session_manager.stop(session_id)
    return {"status": "stopped"}


@router.get("/api/sessions/active")
def list_active_sessions(request: Request):
    with request.app.state.database.connect() as connection:
        rows = connection.execute(
            """SELECT s.id, r.uuid, r.name, s.started_at, s.expires_at, s.status
               FROM support_sessions s
               JOIN routers r ON r.id = s.router_id
               WHERE s.status = 'active' AND s.expires_at > ?
               ORDER BY s.id DESC""",
            (datetime.now(UTC).isoformat(),),
        ).fetchall()
    scope = request.state.actor["scope"]
    return [dict(row) for row in rows if not scope or row["uuid"] == scope]


@router.get("/api/sessions")
def list_sessions(request: Request):
    with request.app.state.database.connect() as connection:
        rows = connection.execute(
            """SELECT s.id, r.uuid, r.name, s.started_at, s.ended_at,
                      s.expires_at, s.status
               FROM support_sessions s
               JOIN routers r ON r.id = s.router_id
               ORDER BY s.id DESC LIMIT 100"""
        ).fetchall()
    scope = request.state.actor["scope"]
    return [dict(row) for row in rows if not scope or row["uuid"] == scope]
