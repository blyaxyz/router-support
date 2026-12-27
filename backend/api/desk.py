"""Operational alerts, thresholds and connection trends."""

import json
import logging
import os
import smtplib
import time
from datetime import UTC, datetime
from email.message import EmailMessage

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from backend.auth import require_engineer

router = APIRouter(prefix="/api", dependencies=[Depends(require_engineer)])


class Rules(BaseModel):
    offline: int = Field(5, ge=1, le=1440)
    degraded: int = Field(3, ge=1, le=1440)
    cpu: int = Field(90, ge=1, le=100)
    ram: int = Field(90, ge=1, le=100)
    temp: int = Field(80, ge=1, le=150)
    loss: int = Field(10, ge=1, le=100)
    flaps: int = Field(5, ge=1, le=100)
    contract: int = Field(7, ge=0, le=90)


def rules(db):
    row = db.execute("SELECT config FROM desk_rules WHERE id=1").fetchone()
    return Rules.model_validate_json(row[0]) if row else Rules()


@router.put("/desk/rules")
def set_rules(data: Rules, request: Request):
    with request.app.state.database.connect() as db:
        db.execute("INSERT OR REPLACE INTO desk_rules VALUES(1,?)", (data.model_dump_json(),))
    return data


@router.post("/desk/alerts/{ident}/accept")
def accept_alert(ident: int, request: Request):
    with request.app.state.database.connect() as db:
        if not db.execute(
            "UPDATE desk_alerts SET actor=? WHERE id=? AND actor IS NULL AND ended IS NULL",
            (request.state.actor["name"], ident),
        ).rowcount:
            raise HTTPException(409, "Уведомление уже обработано")
    return {"ok": True}


@router.post("/routers/{router_uuid}/maintenance")
def quiet(router_uuid: str, request: Request, minutes: int = 60):
    if minutes not in (0, 60, 240, 1440):
        raise HTTPException(422, "Недопустимый интервал")
    with request.app.state.database.connect() as db:
        db.execute(
            "INSERT OR REPLACE INTO desk_mute SELECT id,? FROM routers WHERE uuid=?",
            (int(time.time()) + 60 * minutes, router_uuid),
        )
    return {"ok": True}


def evaluate(manager):
    now = int(time.time())
    notices = []
    with manager.database.connect() as db:
        cfg = rules(db)
        open_items = {
            (r["router_id"], r["kind"]): r["id"]
            for r in db.execute("SELECT * FROM desk_alerts WHERE ended IS NULL")
        }
        rows = db.execute(
            """SELECT r.id,r.name,r.ram_mb,a.status,a.observed_at,s.stamp,s.data,c.until_date,m.until_time,
            (SELECT created_at FROM event_logs WHERE category='backup' AND level IN ('WARNING','ERROR') AND router_uuid=r.uuid ORDER BY id DESC LIMIT 1) backup_error,
            (SELECT COUNT(*) FROM availability WHERE router_id=r.id AND status!='online' AND observed_at>=?) flaps,
            (SELECT status FROM releases_queue WHERE router_id=r.id ORDER BY id DESC LIMIT 1) job
            FROM routers r LEFT JOIN equipment e ON e.router_id=r.id LEFT JOIN clients c ON c.id=e.client_id
            LEFT JOIN desk_mute m ON m.router_id=r.id
            LEFT JOIN availability a ON a.id=(SELECT id FROM availability WHERE router_id=r.id ORDER BY id DESC LIMIT 1)
            LEFT JOIN samples s ON s.router_id=r.id AND s.stamp=(SELECT MAX(stamp) FROM samples WHERE router_id=r.id)""",
            (datetime.fromtimestamp(now - 3600, UTC).isoformat(),),
        ).fetchall()
        for r in rows:
            rid = r["id"]
            alerts = {}
            if r["status"] in ("offline", "degraded") and now - datetime.fromisoformat(
                r["observed_at"]
            ).timestamp() >= 60 * getattr(cfg, r["status"]):
                alerts[r["status"]] = "Нет связи" if r["status"] == "offline" else "Без SSH"
            if r["flaps"] >= cfg.flaps:
                alerts["flaps"] = "Нестабильная связь за час"
            backup = r["backup_error"]
            if (
                backup
                and not db.execute(
                    "SELECT 1 FROM snapshots WHERE router_id=? AND stamp>=unixepoch(?)",
                    (rid, backup),
                ).fetchone()
            ):
                alerts["backup"] = "Ошибка резервирования"
            if r["job"] in ("failed", "rollback"):
                alerts["job"] = "Ошибка обновления агента"
            if r["until_date"]:
                try:
                    days = (
                        datetime.strptime(r["until_date"], "%Y-%m-%d").date()
                        - datetime.now(UTC).date()
                    ).days
                    if days <= cfg.contract:
                        alerts["contract"] = "Обслуживание до " + r["until_date"]
                except ValueError:
                    pass
            if r["stamp"] and now - r["stamp"] < 300 and r["status"] != "offline":
                data = json.loads(r["data"])
                if r["ram_mb"] and data.get("ram", 0) * 100 >= r["ram_mb"] * cfg.ram:
                    alerts["ram"] = "Мало памяти"
                if data.get("temp", 0) >= cfg.temp:
                    alerts["temp"] = "Перегрев"
                if data.get("loss", 0) >= cfg.loss:
                    alerts["loss"] = "Потери пакетов"
                if data.get("cpu", 0) >= cfg.cpu:
                    samples = db.execute(
                        "SELECT stamp,data FROM samples WHERE router_id=? AND stamp>=? ORDER BY stamp",
                        (rid, now - 720),
                    ).fetchall()
                    if (
                        samples
                        and samples[0][0] <= now - 600
                        and all(json.loads(x[1]).get("cpu", 0) >= cfg.cpu for x in samples)
                        and all(b[0] - a[0] <= 300 for a, b in zip(samples, samples[1:]))
                    ):
                        alerts["cpu"] = "Высокая нагрузка CPU более 10 мин"
            for kind, label in alerts.items():
                if open_items.pop((rid, kind), None) is None and (r["until_time"] or 0) <= now:
                    notices.append(r["name"] + " · " + label)
                    db.execute(
                        "INSERT OR IGNORE INTO desk_alerts(router_id,kind,label,started) VALUES(?,?,?,?)",
                        (rid, kind, label, now),
                    )
        for ident in open_items.values():
            item = db.execute(
                "SELECT name,label FROM desk_alerts a JOIN routers r ON r.id=a.router_id LEFT JOIN desk_mute m ON m.router_id=r.id WHERE a.id=? AND coalesce(m.until_time,0)<=?",
                (ident, now),
            ).fetchone()
            if item:
                notices.append("Снято · " + item[0] + " · " + item[1])
        db.executemany(
            "UPDATE desk_alerts SET ended=? WHERE id=?", [(now, i) for i in open_items.values()]
        )
        db.execute("DELETE FROM desk_alerts WHERE ended<?", (now - 31 * 86400,))
        db.execute("DELETE FROM router_changes WHERE stamp<?", (now - 31 * 86400,))

    if notices and os.getenv("ROUTER_SUPPORT_NOTIFY_EMAIL"):
        try:
            msg = EmailMessage()
            msg["Subject"] = "Router Support · изменения состояния"
            msg["From"] = "router-support@localhost"
            msg["To"] = os.environ["ROUTER_SUPPORT_NOTIFY_EMAIL"]
            msg.set_content("\n".join(notices))
            with smtplib.SMTP("127.0.0.1", timeout=5) as smtp:
                smtp.send_message(msg)
        except (OSError, ValueError):
            logging.getLogger("uvicorn.error").warning("Local notification delivery failed")


def fleet_history(db, scope, now):
    """Hourly counts of known states, including the last transition before the window."""
    start = now - 24 * 3600
    samples = db.execute(
        """SELECT a.router_id,unixepoch(a.observed_at),a.status
      FROM routers r JOIN availability a ON a.router_id=r.id
      WHERE (? IS NULL OR r.uuid=?) AND unixepoch(a.observed_at) IS NOT NULL
      AND a.status IN ('online','degraded','offline') AND a.id>=coalesce((
        SELECT id FROM availability p WHERE p.router_id=r.id AND p.observed_at<=?
        ORDER BY p.id DESC LIMIT 1),0)
      ORDER BY a.observed_at,a.id""",
        (scope, scope, datetime.fromtimestamp(start, UTC).isoformat()),
    )
    event = next(samples, None)
    known = {}
    counts = dict(online=0, degraded=0, offline=0)
    history = []
    for stamp in range(start, now, 3600):
        while event and event[1] <= stamp:
            rid, _, status = event
            if rid in known:
                counts[known[rid]] -= 1
            known[rid] = status
            counts[status] += 1
            event = next(samples, None)
        history.append(dict(stamp=stamp, total=len(known), **counts))
    return history


@router.get("/desk")
def desk_status(request: Request):
    actor = request.state.actor
    scope = actor["scope"]
    with request.app.state.database.connect() as db:
        data = db.execute(
            """SELECT a.*,r.name,r.uuid FROM desk_alerts a JOIN routers r ON r.id=a.router_id
            LEFT JOIN desk_mute m ON m.router_id=r.id WHERE (? IS NULL OR r.uuid=?)
            AND coalesce(m.until_time,0)<=? AND (a.kind!='contract' OR ?)
            ORDER BY a.ended IS NOT NULL,coalesce(a.ended,a.started) DESC LIMIT 500""",
            (scope, scope, int(time.time()), actor["role"] != "observer" and not scope),
        ).fetchall()
        muted = db.execute(
            """SELECT uuid,until_time FROM desk_mute m JOIN routers r ON r.id=m.router_id
          WHERE until_time>? AND (? IS NULL OR r.uuid=?)""",
            (int(time.time()), scope, scope),
        )
        latest = []
        open_count = None
        if actor["role"] != "observer" and not scope:
            open_count = db.execute(
                "SELECT COUNT(*) FROM cases WHERE state NOT IN ('closed','resolved')"
            ).fetchone()[0]
            latest = [
                dict(r)
                for r in db.execute(
                    """SELECT t.*,c.name AS client FROM cases t JOIN clients c ON c.id=t.client_id
                    WHERE t.state NOT IN ('closed','resolved')
                    ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                    t.assignee=? DESC,t.id DESC LIMIT 3""",
                    (actor["name"],),
                )
            ]
        from backend.services.insights import incidents

        clusters = incidents(
            db.execute(
                """SELECT r.uuid,r.ip_isp,r.ip_region,r.ip_city,r.agent_version,r.model,
            CASE WHEN a.kind='degraded' THEN json_extract(r.tunnel_diag,'$.reason') END reason,a.kind,a.started
            FROM desk_alerts a JOIN routers r ON r.id=a.router_id LEFT JOIN desk_mute m ON m.router_id=r.id
            WHERE a.ended IS NULL AND a.kind IN ('offline','degraded') AND coalesce(m.until_time,0)<=unixepoch()
            AND (? IS NULL OR r.uuid=?)""",
                (scope, scope),
            )
        )
        trends = {}
        for uuid, values in db.execute(
            """SELECT r.uuid,(SELECT json_group_array(v) FROM
            (SELECT json_extract(data,'$.cpu') v FROM samples WHERE router_id=r.id ORDER BY stamp DESC LIMIT 12))
            FROM routers r WHERE ? IS NULL OR r.uuid=?""",
            (scope, scope),
        ):
            trends[uuid] = [v for v in json.loads(values) if v is not None][::-1]
        completed = (
            []
            if actor["role"] == "observer"
            else [
                dict(x)
                for x in db.execute(
                    """SELECT t.id,r.name,t.status,t.changed FROM tasks t JOIN routers r ON r.id=t.router_id
            WHERE t.actor=? AND (? IS NULL OR r.uuid=?) AND t.changed>unixepoch()-300 AND t.status NOT IN ('running','queued','owner','waiting','sent')
            ORDER BY t.changed DESC LIMIT 10""",
                    (actor["name"], scope, scope),
                )
            ]
        )
        return {
            "fleet_history": fleet_history(db, scope, int(time.time())),
            "open_count": open_count,
            "work": [
                dict(row)
                for row in db.execute(
                    """SELECT t.id,r.uuid,r.name,t.kind,t.status,t.due,t.deadline
                    FROM tasks t JOIN routers r ON r.id=t.router_id WHERE t.actor=? AND (? IS NULL OR r.uuid=?)
                    AND t.status IN ('waiting','running','owner','queued','sent')
                    ORDER BY t.status='waiting' DESC,t.status='running' DESC,t.due LIMIT 4""",
                    (actor["name"], scope, scope),
                )
            ]
            if actor["role"] != "observer"
            else [],
            "completed": completed,
            "incidents": clusters,
            "latest": latest,
            "trends": trends,
            "alerts": [dict(r) for r in data],
            "muted": dict(muted),
            "rules": rules(db),
        }


@router.get("/routers/{router_uuid}/reliability")
def reliability(router_uuid: str, request: Request):
    now = int(time.time())
    with request.app.state.database.connect() as db:
        router = db.execute("SELECT id FROM routers WHERE uuid=?", (router_uuid,)).fetchone()
        if not router:
            raise HTTPException(404, "Нет устройства")
        rid = router[0]
        last = db.execute(
            "SELECT MAX(started_at) FROM support_sessions WHERE router_id=?", (rid,)
        ).fetchone()[0]
        events = [
            (datetime.fromisoformat(r[0]).timestamp(), r[1])
            for r in db.execute(
                "SELECT observed_at,status FROM availability WHERE router_id=? ORDER BY id", (rid,)
            )
        ]
        changes = [
            dict(x)
            for x in db.execute(
                "SELECT stamp,detail FROM router_changes WHERE router_id=? ORDER BY id DESC LIMIT 100",
                (rid,),
            )
        ]
        trend = [
            json.loads(r[0]).get("cpu")
            for r in db.execute(
                "SELECT data FROM samples WHERE router_id=? ORDER BY stamp DESC LIMIT 20", (rid,)
            )
        ]
    periods = []
    for days in (1, 7, 30):
        start = now - days * 86400
        known = max(start, events[0][0]) if events else now
        online = sum(
            max(0, b[0] - max(a[0], start))
            for a, b in zip(events, events[1:] + [(now, None)])
            if a[1] == "online"
        )
        periods.append(
            {
                "days": days,
                "covered": max(0, int(now - known)),
                "percent": round(min(100, 100 * online / (now - known)), 2)
                if now > known
                else None,
            }
        )
    return {
        "last_session": last,
        "periods": periods,
        "changes": changes,
        "trend": trend[::-1],
        "outages": sum(
            1
            for a, b in zip(events, events[1:])
            if b[0] >= now - 86400 and b[1] != "online" and a[1] == "online"
        ),
    }
