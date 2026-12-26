import json
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from backend.auth import require_engineer
from backend.schemas import RouterResponse
from backend.services.availability import LATEST, classify
from backend.services.releases import supports_rollout

router = APIRouter(
    prefix="/api/routers", tags=["routers"], dependencies=[Depends(require_engineer)]
)


def inventory(request, uuid=None):
    uuid = uuid or request.state.actor["scope"]
    query = (
        """SELECT e.client_id, COALESCE(e.lite,0) AS lite, COALESCE(e.consent,0) AS consent,
                      COALESCE(e.approved,0) AS approved, m.data AS sample, m.stamp AS sample_at, r.uuid, r.name, agent_version, model, firmware, ram_mb, mac_address, ssh_port,
                      notes, public_ip, ip_country, ip_region, ip_city, ip_isp, ip_asn,
                      created_at, last_seen, a.status AS observed, a.observed_at
               FROM routers r LEFT JOIN equipment e ON e.router_id=r.id
               LEFT JOIN samples m ON m.router_id=r.id AND m.stamp=(
                   SELECT MAX(stamp) FROM samples WHERE router_id=r.id) """
        + LATEST
    )
    with request.app.state.database.connect() as db:
        rows = db.execute(
            query + (" WHERE r.uuid=?" if uuid else " ORDER BY r.name"),
            (uuid,) if uuid else (),
        ).fetchall()
    threshold = datetime.now(UTC) - timedelta(
        seconds=request.app.state.settings.heartbeat_timeout_seconds
    )
    agent = request.app.state.releases.agent
    result = []
    for row in rows:
        connected = request.app.state.session_manager.tunnel_is_listening(row["ssh_port"])
        status = classify(row["last_seen"], threshold, connected)
        result.append(
            RouterResponse(
                **dict(row),
                status=status,
                tunnel_status="connected" if connected else "disconnected",
                managed_updates=supports_rollout(row["agent_version"]),
                metrics=json.loads(row["sample"]) if row["sample"] else None,
                agent_update=agent.version
                if agent and agent.newer_than(row["agent_version"])
                else "",
                status_since=row["observed_at"] if status == row["observed"] else None,
            )
        )
    return result


@router.get("", response_model=list[RouterResponse])
def list_routers(request: Request):
    return inventory(request)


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
            """SELECT a.status, a.observed_at FROM availability a
               JOIN routers r ON r.id=a.router_id WHERE r.uuid=? ORDER BY a.id DESC LIMIT 100""",
            (router_uuid,),
        ).fetchall()
    return [dict(row) for row in rows]
