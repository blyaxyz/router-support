import secrets
import sqlite3
import time
from typing import Literal
from uuid import UUID

import pyotp
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from backend.auth import require_engineer
from backend.security import token_digest
from backend.vault import vault

router = APIRouter(prefix="/api/accounts", dependencies=[Depends(require_engineer)])


class Account(BaseModel):
    name: str = Field(pattern=r"^[a-zA-Z0-9._-]{2,40}$")
    role: Literal["admin", "engineer", "observer"]
    scope: UUID | None = None
    hours: int = Field(default=0, ge=0, le=8760)


@router.get("/me")
def profile(request: Request):
    return request.state.actor


@router.get("")
def accounts(request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(row)
            for row in db.execute("SELECT name,role,scope,expires FROM accounts ORDER BY name")
        ]


@router.post("")
def create_account(payload: Account, request: Request, response: Response):
    if payload.name == "bootstrap" or (payload.scope and payload.role == "admin"):
        raise HTTPException(422, "Проверьте имя и область доступа")
    settings = request.app.state.settings
    token = secrets.token_urlsafe(32)
    otp = pyotp.random_base32()
    encrypted = vault(settings, "totp").encrypt(otp.encode())
    expires = int(time.time()) + payload.hours * 3600 if payload.hours else 0
    try:
        with request.app.state.database.connect() as db:
            db.execute(
                "INSERT INTO accounts(name,role,digest,otp,scope,expires) VALUES (?,?,?,?,?,?)",
                (
                    payload.name,
                    payload.role,
                    token_digest(token, settings.device_token_pepper),
                    encrypted,
                    str(payload.scope) if payload.scope else None,
                    expires,
                ),
            )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Имя занято или устройство удалено") from exc
    response.headers["Cache-Control"] = "no-store"
    return {"token": token, "otp": otp}


@router.delete("/{name}")
def remove_account(name: str, request: Request):
    if request.state.actor["name"] == name:
        raise HTTPException(409, "Нельзя удалить свою учётную запись")
    with request.app.state.database.connect() as db:
        db.execute("DELETE FROM accounts WHERE name=?", (name,))
        db.execute(
            """UPDATE releases_queue SET status='cancelled', detail='Доступ отозван'
                      WHERE actor=? AND status='queued'""",
            (name,),
        )
        ids = db.execute(
            """SELECT s.id FROM support_sessions s JOIN support_owners o
                         ON s.id=o.session_id WHERE o.actor=? AND s.status='active'""",
            (name,),
        ).fetchall()
    for row in ids:
        request.app.state.session_manager.stop(row["id"],reason="Доступ отозван")
    return {"removed": name}
