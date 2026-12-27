import json
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from backend.auth import require_engineer
from backend.schemas import RouterResponse
from backend.services.availability import LATEST, classify
from backend.services.releases import supports_rollout
from backend.services.rollout import public_key

router = APIRouter(
    prefix="/api/routers", tags=["routers"], dependencies=[Depends(require_engineer)]
)


def inventory(request, uuid=None):
    uuid = uuid or request.state.actor["scope"]
    query = (
        """SELECT EXISTS(SELECT 1 FROM ssh_checks WHERE router_id=r.id AND ok=0 AND stamp>unixepoch()-90) ssh_failed,e.client_id, COALESCE(e.lite,0) AS lite, COALESCE(e.consent,0) AS consent,
                      COALESCE(e.approved,0) AS approved, r.tunnel_diag AS report, m.data AS sample, m.stamp AS sample_at, r.uuid, r.name, agent_version, model, firmware, ram_mb, mac_address, ssh_port,
                      notes, public_ip, ip_country, ip_region, ip_city, ip_isp, ip_asn,
                      created_at, last_seen, q.status AS agent_job, q.version AS job_version, a.status AS observed, a.observed_at
               FROM routers r LEFT JOIN equipment e ON e.router_id=r.id
               LEFT JOIN releases_queue q ON q.router_id=r.id AND q.status IN ('queued','installing','verifying')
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
            """SELECT a.status, a.observed_at, a.tunnel_diag FROM availability a
               JOIN routers r ON r.id=a.router_id WHERE r.uuid=? ORDER BY a.id DESC LIMIT 100""",
            (router_uuid,),
        ).fetchall()
    return [
        dict(row) | {"tunnel_diag": json.loads(row["tunnel_diag"]) if row["tunnel_diag"] else None}
        for row in rows
    ]
