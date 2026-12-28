import json
import time
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator

from backend.auth import require_engineer
from backend.schemas import MetricName
from backend.services import telemetry as readings
from backend.services.releases import supports_rollout

router = APIRouter(prefix="/api", dependencies=[Depends(require_engineer)])


class CustomerFields(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    contact: str = Field(default="", max_length=256)
    address: str = Field(default="", max_length=512)
    provider: str = Field(default="", max_length=128)
    installed: str = Field(default="", max_length=10)
    until_date: str = Field(default="", max_length=10)
    tags: str = Field(default="", max_length=256)
    notes: str = Field(default="", max_length=2000)
    contacts: str = Field(default="", max_length=1500)
    sites: str = Field(default="", max_length=2000)
    priority: Literal["", "normal", "high", "urgent"] = ""
    reminder: str = Field(default="", pattern=r"^(?:|[0-9]{4}-[0-9]{2}-[0-9]{2})$")
    instructions: str = Field(default="", max_length=3000)

    @field_validator("reminder")
    @classmethod
    def date_valid(cls, value):
        from datetime import date

        if value:
            date.fromisoformat(value)
        return value

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Укажите имя клиента")
        return value.strip()


class Customer(CustomerFields):
    id: int | None = None
    routers: list[UUID] = Field(default_factory=list, max_length=1000)
    expected_routers: list[UUID] | None = Field(default=None, max_length=1000)


@router.get("/clients")
def customers(request: Request):
    with request.app.state.database.connect() as db:
        return [dict(row) for row in db.execute("SELECT * FROM clients ORDER BY name")]


@router.post("/clients")
def save_customer(data: Customer, request: Request):
    fields = data.model_dump(include=set(CustomerFields.model_fields))
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if data.id is None:
            cid = db.execute(
                """INSERT INTO clients(name,contact,address,provider,installed,until_date,tags,notes,contacts,sites,priority,reminder,instructions)
                              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                tuple(fields.values()),
            ).lastrowid
        else:
            cid = data.id
            current = db.execute("SELECT * FROM clients WHERE id=?", (cid,)).fetchone()
            if current:
                for key in fields.keys() - data.model_fields_set:
                    fields[key] = current[key]
            if not db.execute(
                """UPDATE clients SET name=?, contact=?, address=?, provider=?, installed=?,
                               until_date=?,tags=?,notes=?,contacts=?,sites=?,priority=?,reminder=?,instructions=? WHERE id=?""",
                (*fields.values(), cid),
            ).rowcount:
                raise HTTPException(404, "Клиент удалён")
            if "routers" in data.model_fields_set:
                if data.expected_routers is not None:
                    assigned = db.execute(
                        """SELECT r.uuid FROM equipment e JOIN routers r ON r.id=e.router_id
                           WHERE e.client_id=?""",
                        (cid,),
                    )
                    if {row[0] for row in assigned} != {str(u) for u in data.expected_routers}:
                        raise HTTPException(
                            409, "Список роутеров изменился. Обновите данные и откройте клиента заново."
                        )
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


def tickets(db, client_id, page, size, state, q, assignee=None):
    cond = " WHERE 1=1"
    params = []
    if client_id is not None:
        cond += " AND t.client_id=?"
        params.append(client_id)
    if assignee is not None:
        cond += " AND t.assignee=?"
        params.append(assignee)
    if state == "open":
        cond += " AND t.state NOT IN ('closed','resolved')"
    elif state:
        cond += " AND t.state=?"
        params.append(state)
    if q.strip():
        db.create_function("fold", 1, str.casefold)
        cond += " AND instr(fold('#'||t.id||' '||c.name||' '||t.note||' '||t.router_name||' '||t.assignee||' '||t.result),?)>0"
        params.append(q.strip().casefold())
    src = (
        " FROM cases t JOIN clients c ON c.id=t.client_id LEFT JOIN support_sessions s ON s.id=t.session_id LEFT JOIN support_owners o ON o.session_id=s.id"
        + cond
    )
    total = db.execute("SELECT COUNT(*)" + src, params).fetchone()[0]
    pages = max(1, (total + size - 1) // size)
    page = min(page, pages)
    rows = db.execute(
        """SELECT t.*,c.name AS client,s.started_at,s.ended_at,s.expires_at,
    (SELECT group_concat(id) FROM snapshots p WHERE p.router_id=s.router_id AND p.actor=coalesce(o.actor,t.actor)
      AND p.stamp BETWEEN unixepoch(s.started_at) AND unixepoch(coalesce(s.ended_at,s.expires_at))) backups,
    (SELECT group_concat(id) FROM reports p WHERE p.router_id=s.router_id AND p.actor=coalesce(o.actor,t.actor)
      AND p.stamp BETWEEN unixepoch(s.started_at) AND unixepoch(coalesce(s.ended_at,s.expires_at))) reports"""
        + src
        + " ORDER BY t.id DESC LIMIT ? OFFSET ?",
        (*params, size, (page - 1) * size),
    )
    return dict(items=[dict(r) for r in rows], total=total, page=page, pages=pages)


@router.get("/clients/{client_id}/cases")
def customer_cases(client_id: int, request: Request, page: int | None = Query(None, ge=1)):
    with request.app.state.database.connect() as db:
        data = tickets(db, client_id, page or 1, 10 if page else 200, "", "")
        return data if page else data["items"]


@router.get("/cases")
def ticket_list(
    request: Request,
    page: int = Query(1, ge=1),
    state: str = "",
    q: str = Query("", max_length=160),
    mine: bool = False,
):
    with request.app.state.database.connect() as db:
        assignee = request.state.actor["name"] if mine else None
        return tickets(db, None, page, 15, state, q, assignee)


class Case(BaseModel):
    note: str = Field(min_length=1, max_length=4000)
    router_name: str = Field(default="", max_length=128)
    router_uuid: UUID | None = None
    session_id: int | None = None
    priority: Literal["low", "normal", "high", "urgent"] = "normal"
    state: Literal["new", "work", "waiting", "later", "resolved", "closed"] = "new"
    assignee: str = Field("", max_length=40)
    result: str = Field("", max_length=4000)


def store_case(request, data, client_id, ident=None):
    now = int(time.time())
    actor = request.state.actor["name"]
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        old = db.execute(
            "SELECT * FROM cases WHERE id=? AND client_id=?", (ident, client_id)
        ).fetchone()
        if (
            ident is not None
            and not old
            or not db.execute("SELECT 1 FROM clients WHERE id=?", (client_id,)).fetchone()
        ):
            raise HTTPException(404, "Клиент или обращение не найдены")
        uuid = str(data.router_uuid) if data.router_uuid else None
        name = data.router_name
        if uuid:
            r = db.execute(
                "SELECT r.name FROM routers r JOIN equipment e ON e.router_id=r.id WHERE r.uuid=? AND e.client_id=?",
                (uuid, client_id),
            ).fetchone()
            if not r and not (old and old["router_uuid"] == uuid):
                raise HTTPException(409, "Устройство не принадлежит клиенту")
            if r:
                name = r[0]
        if data.session_id is not None and not (
            old and old["session_id"] == data.session_id and old["router_uuid"] == uuid
        ):
            if not db.execute(
                """SELECT 1 FROM support_sessions s JOIN routers r ON r.id=s.router_id
                    JOIN support_owners o ON o.session_id=s.id WHERE s.id=? AND r.uuid=? AND o.actor=?""",
                (data.session_id, uuid, actor),
            ).fetchone():
                raise HTTPException(409, "Требуется своя сессия на этом устройстве")
        if not data.note.strip():
            raise HTTPException(422, "Укажите причину обращения")
        fields = (
            name,
            uuid,
            data.session_id,
            data.note.strip(),
            data.result,
            data.priority,
            data.state,
            data.assignee,
            now,
        )
        if old:
            db.execute(
                """UPDATE cases SET router_name=?,router_uuid=?,session_id=?,note=?,result=?,priority=?,state=?,assignee=?,updated=? WHERE id=?""",
                (*fields, ident),
            )
        else:
            ident = db.execute(
                """INSERT INTO cases(router_name,router_uuid,session_id,note,result,priority,state,assignee,updated,client_id,actor,stamp)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (*fields, client_id, actor, now),
            ).lastrowid
        if uuid:
            db.execute(
                "INSERT INTO case_activity(case_id,router_id,sid,stamp,actor,state) SELECT ?,id,?,?,?,? FROM routers WHERE uuid=?",
                (ident, data.session_id, now, actor, data.state, uuid),
            )
    return {"saved": True, "id": ident}


@router.post("/clients/{client_id}/cases")
def add_case(client_id: int, data: Case, request: Request):
    return store_case(request, data, client_id)


@router.put("/clients/{client_id}/cases/{ident}")
def edit_case(client_id: int, ident: int, data: Case, request: Request):
    return store_case(request, data, client_id, ident)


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
        router = db.execute("SELECT id FROM routers WHERE uuid=?", (router_uuid,)).fetchone()
        if not router:
            return []
        since = int(time.time()) - duration
        rows = readings.history(db, router[0], since)
        if metric in readings.NETWORK:
            rows = readings.probes(rows, since)
        return reduce_samples(rows, duration // 360, metric)
