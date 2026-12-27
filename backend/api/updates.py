import time
from uuid import UUID

from anyio import from_thread
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from backend import __version__
from backend.auth import require_engineer
from backend.event_log import log_job, record_event
from backend.services import server_update
from backend.services.releases import supports_rollout
from backend.services.rollout import public_key

router = APIRouter(
    prefix="/api/updates", tags=["updates"], dependencies=[Depends(require_engineer)]
)


@router.get("")
async def status(request: Request):
    return with_installer(request.app.state.releases.status())


@router.post("/check")
async def check(request: Request):
    return with_installer(await request.app.state.releases.check())


def with_installer(info):
    return {
        **info,
        "server_enabled": server_update.SOCKET.is_socket(),
        "server_job": server_update.status(),
    }


class ServerRelease(BaseModel, extra="forbid"):
    tag: str = Field(max_length=64)


@router.post("/server", status_code=202)
def upgrade_server(payload: ServerRelease, request: Request):
    state = request.app.state
    checker = state.releases
    release = checker.latest.get("server")
    if (
        checker.error
        or not release
        or release.tag != payload.tag
        or not release.newer_than(__version__)
    ):
        raise HTTPException(409, "Проверьте доступную версию сервера")
    with state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if server_update.running():
            raise HTTPException(409, "Сервер уже обновляется")
        if db.execute("SELECT 1 FROM support_sessions WHERE status='active' LIMIT 1").fetchone():
            raise HTTPException(
                409, "Завершите активные сессии поддержки перед обновлением сервера"
            )
        if db.execute(
            "SELECT 1 FROM releases_queue WHERE status IN ('installing','verifying') LIMIT 1"
        ).fetchone():
            raise HTTPException(409, "Дождитесь завершения установки на роутере")
        job = server_update.start(release.tag)
    record_event(
        state.database,
        "info",
        "update",
        f"{request.state.actor['name']} запустил обновление сервера {release.tag}",
    )
    return job


@router.get("/jobs")
def jobs(request: Request):
    with request.app.state.database.connect() as db:
        rows = db.execute("""SELECT q.*,r.name,r.uuid FROM releases_queue q
            JOIN routers r ON r.id=q.router_id
            WHERE q.status IN ('queued','installing','verifying') OR q.id IN (
                SELECT id FROM releases_queue WHERE status NOT IN ('queued','installing','verifying')
                ORDER BY id DESC LIMIT 300
            ) ORDER BY q.id DESC""")
        return {"configured": public_key() is not None, "items": [dict(row) for row in rows]}


class Selection(BaseModel):
    routers: list[UUID] = Field(min_length=1, max_length=1000)
    tag: str


@router.post("/jobs")
def schedule(payload: Selection, request: Request):
    checker = request.app.state.releases
    release = checker.agent
    if not public_key() or checker.error or not release or release.tag != payload.tag:
        raise HTTPException(409, "Проверьте релиз и ключ подписи")
    now = int(time.time())
    count = 0
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        for uuid in set(payload.routers):
            row = db.execute(
                "SELECT id,agent_version FROM routers WHERE uuid=?", (str(uuid),)
            ).fetchone()
            if row and release.newer_than(row["agent_version"]):
                if not supports_rollout(row["agent_version"]):
                    raise HTTPException(
                        409, "Обновите старую службу OpenWrt вручную для поддержки отката"
                    )
                created = db.execute(
                    """INSERT OR IGNORE INTO releases_queue
                    (router_id,stamp,actor,version,tag,status,detail,changed)
                    VALUES(?,?,?,?,?,'queued','Ожидание связи, согласия и завершения поддержки',?)""",
                    (
                        row["id"],
                        now,
                        request.state.actor["name"],
                        release.version,
                        release.tag,
                        now,
                    ),
                )
                if created.rowcount:
                    count += 1
                    log_job(db, created.lastrowid)
    if count:
        from_thread.run_sync(request.app.state.rollout_ready.set)
    return {"count": count}


@router.delete("/jobs/{ident}")
def cancel(ident: int, request: Request):
    with request.app.state.database.connect() as db:
        if not db.execute(
            """UPDATE releases_queue SET status='cancelled',detail='Отменено вручную',
                           changed=? WHERE id=? AND status='queued'""",
            (int(time.time()), ident),
        ).rowcount:
            raise HTTPException(409, "Задание уже запущено")
        log_job(db, ident)
    return {"cancelled": True}
