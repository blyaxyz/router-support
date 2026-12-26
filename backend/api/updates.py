import time
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from backend.auth import require_engineer
from backend.event_log import log_job
from backend.services.releases import supports_rollout
from backend.services.rollout import public_key

router = APIRouter(
    prefix="/api/updates", tags=["updates"], dependencies=[Depends(require_engineer)]
)


@router.get("")
async def status(request: Request):
    return request.app.state.releases.status()


@router.post("/check")
async def check(request: Request):
    return await request.app.state.releases.check()


@router.get("/jobs")
def jobs(request: Request):
    with request.app.state.database.connect() as db:
        rows = db.execute("""SELECT q.*,r.name FROM releases_queue q JOIN routers r ON r.id=q.router_id
                           ORDER BY q.id DESC LIMIT 300""")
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
