import json
import time
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from backend.auth import require_engineer
from backend.schemas import RouterResponse
from backend.services.availability import LATEST, classify
from backend.services.insights import connectivity, score
from backend.services.releases import supports_rollout
from backend.services.rollout import public_key

router = APIRouter(
    prefix="/api/routers", tags=["routers"], dependencies=[Depends(require_engineer)]
)


def inventory(request, uuid=None):
    uuid = uuid or request.state.actor["scope"]
    query = (
        """SELECT (SELECT COUNT(*) FROM availability WHERE router_id=r.id AND status!='online' AND observed_at>=?) drops,
               (SELECT max(stamp) FROM snapshots WHERE router_id=r.id) last_backup,
               c.last_success AS ssh_last_success, c.last_retry AS ssh_last_retry,
               (c.ok=0 AND c.stamp>unixepoch()-90) ssh_failed,e.client_id, COALESCE(e.lite,0) AS lite, COALESCE(e.consent,0) AS consent,
                      COALESCE(e.approved,0) AS approved, r.hardware AS device_hw,r.tunnel_diag AS report, m.data AS sample, m.stamp AS sample_at, r.uuid, r.name, agent_version, model, firmware, ram_mb, mac_address, ssh_port,
                      notes, public_ip, ip_country, ip_region, ip_city, ip_isp, ip_asn,
                      created_at, last_seen, q.status AS agent_job, q.version AS job_version, a.status AS observed, a.observed_at
               FROM routers r LEFT JOIN ssh_checks c ON c.router_id=r.id LEFT JOIN equipment e ON e.router_id=r.id
               LEFT JOIN releases_queue q ON q.router_id=r.id AND q.status IN ('queued','installing','verifying')
               LEFT JOIN samples m ON m.router_id=r.id AND m.stamp=(
                   SELECT MAX(stamp) FROM samples WHERE router_id=r.id) """
        + LATEST
    )
    with request.app.state.database.connect() as db:
        rows = db.execute(
            query + (" WHERE r.uuid=?" if uuid else " ORDER BY r.name"),
            ((datetime.now(UTC) - timedelta(days=1)).isoformat(),) + ((uuid,) if uuid else ()),
        ).fetchall()
    threshold = datetime.now(UTC) - timedelta(
        seconds=request.app.state.settings.heartbeat_timeout_seconds
    )
    agent = request.app.state.releases.agent
    tag = agent.tag if agent and not request.app.state.releases.error else ""
    configured = public_key() is not None
    result = []
    for row in rows:
        connected = request.app.state.session_manager.tunnel_is_listening(row["ssh_port"])
        status = classify(row["last_seen"], threshold, connected and not row["ssh_failed"])
        result.append(
            RouterResponse(
                **dict(row),
                status=status,
                hardware=json.loads(row["device_hw"]) if row["device_hw"] else None,
                tunnel_diag=json.loads(row["report"]) if row["report"] else None,
                tunnel_status="connected" if connected else "disconnected",
                agent_tag=tag,
                updates_configured=configured,
                managed_updates=supports_rollout(row["agent_version"]),
                metrics=json.loads(row["sample"]) if row["sample"] else None,
                agent_update=agent.version
                if agent and agent.newer_than(row["agent_version"])
                else "",
                status_since=row["observed_at"] if status == row["observed"] else None,
            )
        )
    for item in result:
        item.health = score(item, int(time.time()))
    return result


@router.get("")
def list_routers(request: Request, delta: str = ""):
    rows = inventory(request)
    if not delta:
        return rows
    import hashlib

    from fastapi.responses import JSONResponse

    state = request.app.state
    scope = request.state.actor["scope"] or ""
    previous = getattr(state, "inventory_cache", {}).get((scope, delta), {})
    changes = []
    versions = {}
    for item in rows:
        value = item.model_dump(mode="json")
        key = value["uuid"]
        digest = hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()
        versions[key] = digest
        if previous.get(key) != digest:
            changes.append(value)
    token = hashlib.sha256(json.dumps(versions, sort_keys=True).encode()).hexdigest()
    cache = getattr(state, "inventory_cache", {})
    state.inventory_cache = {**dict(list(cache.items())[-15:]), (scope, token): versions}
    return JSONResponse({"revision": token, "items": changes, "order": list(versions)})


@router.get("/{router_uuid}/connectivity")
def internet_history(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        row = db.execute("SELECT id FROM routers WHERE uuid=?", (router_uuid,)).fetchone()
        if not row:
            raise HTTPException(404, "Устройство недоступно")
        return connectivity(db, row[0], int(time.time()))


@router.get("/{router_uuid}", response_model=RouterResponse)
def get_router(router_uuid: str, request: Request):
    rows = inventory(request, router_uuid)
    if not rows:
        raise HTTPException(404, "router not found")
    return rows[0]


@router.get("/{router_uuid}/availability")
def history(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        rows = db.execute(
            """SELECT a.status, a.observed_at, a.tunnel_diag FROM availability a
               JOIN routers r ON r.id=a.router_id WHERE r.uuid=? ORDER BY a.id DESC LIMIT 100""",
            (router_uuid,),
        ).fetchall()
    return [
        dict(row) | {"tunnel_diag": json.loads(row["tunnel_diag"]) if row["tunnel_diag"] else None}
        for row in rows
    ]
