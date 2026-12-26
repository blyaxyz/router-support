import json
import time
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from backend.auth import require_engineer
from backend.schemas import MetricName
from backend.services.releases import supports_rollout

router = APIRouter(prefix="/api", dependencies=[Depends(require_engineer)])


class Customer(BaseModel):
    id: int | None = None
    name: str = Field(min_length=1, max_length=128)
    contact: str = Field(default="", max_length=256)
    address: str = Field(default="", max_length=512)
    provider: str = Field(default="", max_length=128)
    installed: str = Field(default="", max_length=10)
    until_date: str = Field(default="", max_length=10)
    tags: str = Field(default="", max_length=256)
    notes: str = Field(default="", max_length=2000)
    routers: list[UUID] = Field(default_factory=list, max_length=1000)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Укажите имя клиента")
        return value.strip()


@router.get("/clients")
def customers(request: Request):
    with request.app.state.database.connect() as db:
        return [dict(row) for row in db.execute("SELECT * FROM clients ORDER BY name")]


@router.post("/clients")
def save_customer(data: Customer, request: Request):
    fields = data.model_dump(exclude={"id", "routers"})
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if data.id is None:
            cid = db.execute(
                """INSERT INTO clients(name,contact,address,provider,installed,until_date,tags,notes)
                              VALUES(?,?,?,?,?,?,?,?)""",
                tuple(fields.values()),
            ).lastrowid
        else:
            cid = data.id
            if not db.execute(
                """UPDATE clients SET name=?, contact=?, address=?, provider=?, installed=?,
                               until_date=?,tags=?,notes=? WHERE id=?""",
                (*fields.values(), cid),
            ).rowcount:
                raise HTTPException(404, "Клиент удалён")
            if "routers" in data.model_fields_set:
                db.execute("UPDATE equipment SET client_id=NULL WHERE client_id=?", (cid,))
        for uuid in data.routers:
            if not db.execute(
                """INSERT INTO equipment(router_id,client_id) SELECT id,? FROM routers WHERE uuid=?
                              ON CONFLICT(router_id) DO UPDATE SET client_id=excluded.client_id
                              WHERE equipment.client_id IS NULL""",
                (cid, str(uuid)),
            ).rowcount:
                raise HTTPException(409, "Устройство уже назначено другому клиенту или удалено")
    return {"id": cid}


@router.get("/clients/{client_id}/cases")
def customer_cases(client_id: int, request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM cases WHERE client_id=? ORDER BY id DESC LIMIT 200", (client_id,)
            )
        ]


class Case(BaseModel):
    note: str = Field(min_length=1, max_length=4000)
    router_name: str = Field(default="", max_length=128)


@router.post("/clients/{client_id}/cases")
def add_case(client_id: int, data: Case, request: Request):
    with request.app.state.database.connect() as db:
        if not db.execute(
            """INSERT INTO cases(client_id,router_name,actor,stamp,note)
                          SELECT id,?,?,?,? FROM clients WHERE id=?""",
            (data.router_name, request.state.actor["name"], int(time.time()), data.note, client_id),
        ).rowcount:
            raise HTTPException(404, "Клиент удалён")
    return {"saved": True}


class Policy(BaseModel):
    consent: bool
    lite: bool


@router.put("/routers/{router_uuid}/policy")
def policy(router_uuid: str, data: Policy, request: Request):
    with request.app.state.database.connect() as db:
        if data.consent:
            row = db.execute(
                "SELECT agent_version FROM routers WHERE uuid=?", (router_uuid,)
            ).fetchone()
            if not row or not supports_rollout(row[0]):
                raise HTTPException(
                    409, "Для согласия владельца требуется агент 2026.12.26.2 или новее"
                )
        if not db.execute(
            """INSERT INTO equipment(router_id,consent,lite) SELECT id,?,? FROM routers
                          WHERE uuid=? ON CONFLICT(router_id) DO UPDATE SET consent=excluded.consent,
                          lite=excluded.lite,approved=0""",
            (data.consent, data.lite, router_uuid),
        ).rowcount:
            raise HTTPException(404, "Устройство удалено")
    return data


def reduce_samples(rows, width, metric=None):
    """Retain the real readings at each extremum and the last reading per interval."""
    points = []
    bucket = None
    low, high, last = {}, {}, {}

    def flush():
        selected = {
            point["stamp"]: point for group in (low, high, last) for point in group.values()
        }
        points.extend(selected[stamp] for stamp in sorted(selected))

    for row in rows:
        stamp = row["stamp"]
        if stamp // width != bucket:
            flush()
            low.clear()
            high.clear()
            last.clear()
            bucket = stamp // width
        values = json.loads(row["data"])
        if metric is not None:
            if metric not in values:
                continue
            values = {metric: values[metric]}
        point = {"stamp": stamp, **values}
        for key, value in values.items():
            if key not in low or value < low[key][key]:
                low[key] = point
            if key not in high or value > high[key][key]:
                high[key] = point
            last[key] = point
    flush()
    return points


@router.get("/routers/{router_uuid}/metrics")
def telemetry(
    router_uuid: str,
    request: Request,
    hours: Literal["1", "24", "168", "720"] = "24",
    metric: MetricName | None = None,
):
    duration = int(hours) * 3600
    with request.app.state.database.connect() as db:
        rows = db.execute(
            """SELECT data,stamp FROM samples WHERE router_id=(
                          SELECT id FROM routers WHERE uuid=?) AND stamp>=?
                          ORDER BY stamp""",
            (router_uuid, int(time.time()) - duration),
        )
        return reduce_samples(rows, duration // 360, metric)
