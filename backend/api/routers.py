from __future__ import annotations

import json
import logging
import sqlite3
from datetime import UTC, datetime, timedelta
from ipaddress import IPv4Address
from typing import Annotated

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    Header,
    HTTPException,
    Request,
    Response,
    status,
)

from backend.access import external_client_ip
from backend.auth import require_engineer as _require_engineer
from backend.authorized_keys import sync_authorized_keys
from backend.event_log import record_event
from backend.ip_lookup import enrich_router_ip
from backend.schemas import (
    HeartbeatRequest,
    HeartbeatResponse,
    PendingConnectionResponse,
    RegisterRequest,
    RegisterResponse,
    RenameRouterRequest,
    RouterNotesRequest,
)
from backend.security import (
    new_device_token,
    secrets_match,
    token_digest,
    tokens_match,
)

router = APIRouter(prefix="/api/routers", tags=["routers"])
logger = logging.getLogger("uvicorn.error")


def _bearer(authorization: Annotated[str | None, Header()] = None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing bearer token")
    return authorization.removeprefix("Bearer ").strip()


def _now() -> datetime:
    return datetime.now(UTC).replace(microsecond=0)


def _all_key_rows(connection: sqlite3.Connection) -> list[dict]:
    return [
        dict(row)
        for row in connection.execute(
            "SELECT uuid, public_key, ssh_port FROM routers ORDER BY ssh_port"
        ).fetchall()
    ]


def _record_unknown_connection(
    payload: HeartbeatRequest, request: Request, token: str, now: datetime
) -> None:
    database = request.app.state.database
    settings = request.app.state.settings
    uuid = str(payload.uuid)
    presented_digest = token_digest(token, settings.device_token_pepper)
    client_ip = external_client_ip(request.scope)
    public_ip = str(client_ip) if isinstance(client_ip, IPv4Address) else ""
    with database.connect() as connection:
        existing = connection.execute(
            "SELECT * FROM pending_connections WHERE uuid = ?", (uuid,)
        ).fetchone()
        if existing and existing["trusted"]:
            same_token = secrets_match(presented_digest, existing["token_digest"])
            same_key = not payload.public_key or secrets_match(
                payload.public_key, existing["public_key"]
            )
            if not (same_token and same_key):
                logger.warning(
                    "recovery attempt identity mismatch router_uuid=%s source=%s",
                    uuid,
                    public_ip or "unknown",
                )
                return
            connection.execute(
                """UPDATE pending_connections SET status = 'pending', name = ?,
                   model = ?, firmware = ?, ram_mb = ?, mac_address = ?,
                   router_ssh_host_key = ?, public_ip = ?, agent_protocol = ?,
                   last_seen = ?, attempt_count = attempt_count + 1 WHERE id = ?""",
                (
                    payload.hostname or existing["name"],
                    payload.model or existing["model"],
                    payload.firmware or existing["firmware"],
                    payload.ram_mb or existing["ram_mb"],
                    payload.mac_address or existing["mac_address"],
                    payload.ssh_host_key or existing["router_ssh_host_key"],
                    public_ip,
                    payload.agent_protocol or existing["agent_protocol"],
                    now.isoformat(),
                    existing["id"],
                ),
            )
            trusted = True
        else:
            if not payload.public_key:
                return
            connection.execute(
                """DELETE FROM pending_connections WHERE id IN (
                       SELECT id FROM pending_connections
                       WHERE trusted = 0 AND status != 'accepted'
                       ORDER BY last_seen ASC LIMIT MAX(
                           (SELECT count(*) FROM pending_connections
                            WHERE trusted = 0 AND status != 'accepted') - 199, 0
                       )
                   )"""
            )
            connection.execute(
                """INSERT INTO pending_connections
                   (uuid, status, trusted, name, model, firmware, ram_mb,
                    mac_address, public_key, router_ssh_host_key, token_digest,
                    public_ip, agent_protocol, first_seen, last_seen, attempt_count)
                   VALUES (?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                   ON CONFLICT(uuid) DO UPDATE SET
                     status = 'pending', name = excluded.name, model = excluded.model,
                     firmware = excluded.firmware, ram_mb = excluded.ram_mb,
                     mac_address = excluded.mac_address,
                     public_key = excluded.public_key,
                     router_ssh_host_key = excluded.router_ssh_host_key,
                     token_digest = excluded.token_digest,
                     public_ip = excluded.public_ip,
                     agent_protocol = excluded.agent_protocol,
                     last_seen = excluded.last_seen,
                     attempt_count = pending_connections.attempt_count + 1""",
                (
                    uuid,
                    payload.hostname or "",
                    payload.model or "",
                    payload.firmware or "",
                    payload.ram_mb,
                    payload.mac_address or "",
                    payload.public_key or "",
                    payload.ssh_host_key or "",
                    presented_digest,
                    public_ip,
                    payload.agent_protocol or 0,
                    now.isoformat(),
                    now.isoformat(),
                ),
            )
            trusted = False
    record_event(
        database,
        "warning" if trusted else "info",
        "pending_connection",
        f"unregistered device is requesting recovery; trusted={trusted}, source={public_ip or 'unknown'}",
        uuid,
    )


@router.post("/register", response_model=RegisterResponse, status_code=200)
def register(payload: RegisterRequest, request: Request, token: str = Depends(_bearer)):
    settings = request.app.state.settings
    if not secrets_match(token, settings.bootstrap_token):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid bootstrap token")

    database = request.app.state.database
    device_token = new_device_token()
    now = _now().isoformat()
    with database.connect() as connection:
        # Serialize allocation so concurrent registrations cannot select one port.
        connection.execute("BEGIN IMMEDIATE")
        existing = connection.execute(
            """SELECT id, uuid, public_key, ssh_port, mac_address
               FROM routers WHERE uuid = ?""",
            (str(payload.uuid),),
        ).fetchone()
        matched_by_mac = False
        if not existing and payload.mac_address:
            mac_matches = connection.execute(
                """SELECT id, uuid, public_key, ssh_port, mac_address
                   FROM routers WHERE UPPER(mac_address) = ? LIMIT 2""",
                (payload.mac_address.upper(),),
            ).fetchall()
            if len(mac_matches) > 1:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "MAC address is registered for multiple devices",
                )
            if mac_matches:
                existing = mac_matches[0]
                matched_by_mac = True
        was_existing = bool(existing)
        if existing:
            key_matches = secrets_match(existing["public_key"], payload.public_key)
            mac_matches = bool(
                payload.mac_address
                and existing["mac_address"]
                and secrets_match(existing["mac_address"].upper(), payload.mac_address.upper())
            )
            if not key_matches and not mac_matches:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "UUID is registered with another SSH key",
                )
            reverse_port = existing["ssh_port"]
            connection.execute(
                """UPDATE routers SET uuid = ?, name = ?, model = ?, firmware = ?,
                   ram_mb = ?, mac_address = ?, public_key = ?, token_digest = ?,
                   agent_protocol = ?, agent_version = ?, tunnel_diag = NULL, last_seen = ? WHERE id = ?""",
                (
                    str(payload.uuid),
                    payload.hostname,
                    payload.model,
                    payload.firmware,
                    payload.ram_mb,
                    payload.mac_address,
                    payload.public_key,
                    token_digest(device_token, settings.device_token_pepper),
                    payload.agent_protocol,
                    payload.agent_version,
                    now,
                    existing["id"],
                ),
            )
        else:
            used = {row[0] for row in connection.execute("SELECT ssh_port FROM routers").fetchall()}
            reverse_port = next(
                (
                    port
                    for port in range(settings.reverse_port_start, settings.reverse_port_end + 1)
                    if port not in used
                ),
                None,
            )
            if reverse_port is None:
                raise HTTPException(503, "reverse SSH port pool exhausted")
            cursor = connection.execute(
                """INSERT INTO routers
                   (uuid, name, model, firmware, ram_mb, mac_address, ssh_port, public_key,
                    token_digest, agent_protocol, agent_version, created_at, last_seen)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    str(payload.uuid),
                    payload.hostname,
                    payload.model,
                    payload.firmware,
                    payload.ram_mb,
                    payload.mac_address,
                    reverse_port,
                    payload.public_key,
                    token_digest(device_token, settings.device_token_pepper),
                    payload.agent_protocol,
                    payload.agent_version,
                    now,
                    now,
                ),
            )
            for name, local_port in (("web", 80), ("v2raya", 2017), ("nfqws2", 8090)):
                connection.execute(
                    """INSERT INTO services (router_id, name, local_port, enabled)
                       VALUES (?, ?, ?, ?)""",
                    (cursor.lastrowid, name, local_port, 0),
                )
        connection.execute(
            "UPDATE routers SET hardware=? WHERE uuid=?",
            (payload.hardware.model_dump_json() if payload.hardware else None, str(payload.uuid)),
        )
        sync_authorized_keys(settings.authorized_keys_file, _all_key_rows(connection))

    record_event(
        database,
        "info",
        "registration",
        f"device {'re-enrolled by MAC' if matched_by_mac else 're-registered' if was_existing else 'registered'}; "
        f"hostname={payload.hostname}, reverse_port={reverse_port}",
        str(payload.uuid),
    )

    return RegisterResponse(
        uuid=payload.uuid,
        device_token=device_token,
        ssh_host=settings.ssh_host,
        ssh_host_key=settings.ssh_host_key,
        ssh_user=settings.ssh_user,
        ssh_server_port=settings.ssh_port,
        reverse_port=reverse_port,
    )


@router.post("/heartbeat", response_model=HeartbeatResponse)
def heartbeat(
    payload: HeartbeatRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    token: str = Depends(_bearer),
):
    settings = request.app.state.settings
    now = _now()
    with request.app.state.database.connect() as connection:
        row = connection.execute(
            """SELECT id, token_digest, public_ip, ip_isp, ip_lookup_at, ssh_port
               FROM routers WHERE uuid = ?""",
            (str(payload.uuid),),
        ).fetchone()
    if not row:
        if not settings.migration_relay:
            _record_unknown_connection(payload, request, token, now)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "device awaits engineer approval")
    if not tokens_match(token, row["token_digest"], settings.device_token_pepper):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid device credentials")
    if settings.migration_relay:
        # Keep the old database frozen. Only already enrolled devices may learn the new endpoint.
        return HeartbeatResponse(
            server_time=now,
            server_url=settings.migration_server_url,
            ssh_host=settings.migration_ssh_host,
            ssh_host_key=settings.migration_ssh_host_key,
            ssh_server_port=settings.migration_ssh_port,
            tunnel_connected=False,
            support_public_key=settings.support_public_key.read_text(encoding="utf-8").strip(),
        )
    with request.app.state.database.connect() as connection:
        updates = {"last_seen": now.isoformat(), "agent_version": payload.agent_version or ""}
        if payload.hardware:
            updates["hardware"] = payload.hardware.model_dump_json()
        updates["tunnel_diag"] = (
            payload.tunnel_diag.model_dump_json() if payload.tunnel_diag else None
        )
        client_ip = external_client_ip(request.scope)
        lookup_ip = ""
        if isinstance(client_ip, IPv4Address):
            public_ip = str(client_ip)
            ip_changed = public_ip != row["public_ip"]
            lookup_due = ip_changed
            if not lookup_due and not row["ip_isp"] and row["ip_lookup_at"]:
                lookup_due = datetime.fromisoformat(row["ip_lookup_at"]) < now - timedelta(hours=6)
            if not row["ip_lookup_at"]:
                lookup_due = True
            updates["public_ip"] = public_ip
            if ip_changed:
                updates.update(ip_country="", ip_region="", ip_city="", ip_isp="", ip_asn="")
            if client_ip.is_global and settings.ip_lookup_url and lookup_due:
                updates["ip_lookup_at"] = now.isoformat()
                lookup_ip = public_ip
        for field in (
            "hostname",
            "model",
            "firmware",
            "ram_mb",
            "mac_address",
            "ssh_host_key",
            "agent_protocol",
        ):
            value = getattr(payload, field)
            if value is not None:
                database_field = {
                    "hostname": "name",
                    "ssh_host_key": "router_ssh_host_key",
                }.get(field, field)
                updates[database_field] = value
        assignments = ", ".join(f"{field} = ?" for field in updates)
        connection.execute(
            f"UPDATE routers SET {assignments} WHERE uuid = ?",  # fields are fixed above
            (*updates.values(), str(payload.uuid)),
        )
        router_id = row["id"]
        connection.execute(
            "UPDATE migration_devices SET received_at=? WHERE router_id=? AND received_at IS NULL",
            (now.isoformat(), router_id),
        )
        stamp = int(now.timestamp())
        if (
            updates.get("public_ip")
            and row["public_ip"]
            and updates["public_ip"] != row["public_ip"]
        ):
            connection.execute(
                "INSERT INTO router_changes(router_id,stamp,detail) VALUES(?,?,?)",
                (router_id, stamp, f"IP {row['public_ip']} → {updates['public_ip']}"),
            )
        if payload.metrics and "uptime" in payload.metrics:
            prev = connection.execute(
                "SELECT data FROM samples WHERE router_id=? ORDER BY stamp DESC LIMIT 1",
                (router_id,),
            ).fetchone()
            if prev and json.loads(prev[0]).get("uptime", 0) > payload.metrics["uptime"]:
                connection.execute(
                    "INSERT INTO router_changes(router_id,stamp,detail) VALUES(?,?,?)",
                    (router_id, stamp, "Снижение uptime · вероятная перезагрузка"),
                )
        if payload.owner_approved:
            connection.execute(
                "UPDATE equipment SET approved=? WHERE router_id=? AND consent=1",
                (stamp + 600, router_id),
            )
        policy = connection.execute(
            "SELECT lite FROM equipment WHERE router_id=?", (router_id,)
        ).fetchone()
        if payload.metrics:
            uptime = payload.metrics.get("uptime")
            if uptime is not None:
                connection.execute(
                    """UPDATE tasks SET status='done',detail='Перезагрузка подтверждена по uptime',progress=100,changed=? WHERE router_id=? AND kind='reboot' AND status='sent' AND ? < ?-changed+2 AND ?-changed>=5""",
                    (stamp, router_id, uptime, stamp, stamp),
                )
        run_reboot = 0
        if payload.approved_reboot and not settings.migration_server_url:
            from backend.api.operations import approved_reboot

            run_reboot = approved_reboot(connection, router_id, payload.approved_reboot, stamp)
        if payload.guard_result:
            ident, result = payload.guard_result.split()
            connection.execute(
                """UPDATE tasks SET status=?,changed=?, detail=CASE WHEN ?='confirmed' THEN 'Настройки приняты' ELSE 'Возвращена предыдущая конфигурация' END
            WHERE router_id=? AND id=? AND status IN ('waiting','unknown','running','failed')""",
                (result, stamp, result, router_id, int(ident)),
            )
        if payload.metrics:
            if payload.telemetry:
                payload.metrics.update(payload.telemetry)
            if payload.tunnel_diag:
                payload.metrics.update(
                    ssh_attempts=payload.tunnel_diag.attempts,
                    ssh_restarts=payload.tunnel_diag.restarts,
                )
            if payload.quality:
                payload.metrics.update(payload.quality)
            connection.execute(
                """INSERT OR REPLACE INTO samples(router_id,stamp,data)
                               VALUES(?,?,?)""",
                (router_id, stamp, json.dumps(payload.metrics, separators=(",", ":"))),
            )
            connection.execute(
                "DELETE FROM samples WHERE router_id=? AND stamp<?", (router_id, stamp - 31 * 86400)
            )
    if lookup_ip:
        record_event(
            request.app.state.database,
            "info",
            "heartbeat",
            f"external IP changed to {lookup_ip}; location lookup scheduled",
            str(payload.uuid),
        )
        background_tasks.add_task(
            enrich_router_ip,
            request.app.state.database,
            router_id,
            lookup_ip,
            settings.ip_lookup_url,
        )
    support_public_key = settings.support_public_key.read_text(encoding="utf-8").strip()
    migration_enabled = bool(settings.migration_server_url)
    agent = request.app.state.releases.agent
    from backend.api.operations import heartbeat_check

    listening = request.app.state.session_manager.tunnel_is_listening(row["ssh_port"])
    reconnect = False
    if not migration_enabled and payload.recovery_capable:
        reconnect = heartbeat_check(request.app.state.database, row, listening)
    return HeartbeatResponse(
        reconnect=reconnect,
        run_reboot=run_reboot,
        lite_mode=bool(policy and policy["lite"]),
        agent_update=agent.version if agent and agent.newer_than(payload.agent_version) else "",
        server_time=now,
        support_public_key=support_public_key,
        server_url=(
            settings.migration_server_url
            if migration_enabled
            else f"https://{settings.public_base_domain}"
        ),
        ssh_host=(settings.migration_ssh_host if migration_enabled else settings.ssh_host),
        ssh_host_key=(
            settings.migration_ssh_host_key if migration_enabled else settings.ssh_host_key
        ),
        ssh_server_port=(settings.migration_ssh_port if migration_enabled else settings.ssh_port),
        tunnel_connected=listening,
    )


@router.get(
    "/pending-connections",
    response_model=list[PendingConnectionResponse],
    dependencies=[Depends(_require_engineer)],
)
def list_pending_connections(request: Request):
    if request.state.actor["role"] != "admin":
        return []
    with request.app.state.database.connect() as connection:
        rows = connection.execute(
            """SELECT id, uuid, status, trusted, name, model, firmware,
                      mac_address, public_ip, agent_protocol, first_seen,
                      last_seen, attempt_count, public_key
               FROM pending_connections WHERE status = 'pending'
               ORDER BY last_seen DESC"""
        ).fetchall()
    result = []
    for row in rows:
        item = dict(row)
        item["trusted"] = bool(row["trusted"])
        item["restorable"] = bool(row["public_key"])
        result.append(PendingConnectionResponse(**item))
    return result


@router.post(
    "/pending-connections/{connection_id}/accept",
    dependencies=[Depends(_require_engineer)],
)
def accept_pending_connection(connection_id: int, request: Request):
    settings = request.app.state.settings
    database = request.app.state.database
    now = _now().isoformat()
    with database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        pending = connection.execute(
            "SELECT * FROM pending_connections WHERE id = ? AND status = 'pending'",
            (connection_id,),
        ).fetchone()
        if not pending:
            raise HTTPException(404, "pending connection not found")
        if not pending["public_key"]:
            raise HTTPException(
                409, "device did not provide its SSH key; update or reinstall its agent"
            )
        conflict = connection.execute(
            "SELECT id FROM routers WHERE uuid = ? OR (mac_address != '' AND UPPER(mac_address) = UPPER(?))",
            (pending["uuid"], pending["mac_address"]),
        ).fetchone()
        if conflict:
            raise HTTPException(409, "device UUID or MAC is already registered")
        used = {row[0] for row in connection.execute("SELECT ssh_port FROM routers").fetchall()}
        # The preferred port is stored from a previous registration, so it is
        # only honoured while it still lies inside the configured pool.
        preferred = pending["preferred_ssh_port"]
        if preferred and not (
            settings.reverse_port_start <= preferred <= settings.reverse_port_end
        ):
            preferred = None
        reverse_port = (
            preferred
            if preferred and preferred not in used
            else next(
                (
                    port
                    for port in range(settings.reverse_port_start, settings.reverse_port_end + 1)
                    if port not in used
                ),
                None,
            )
        )
        if reverse_port is None:
            raise HTTPException(503, "reverse SSH port pool exhausted")
        cursor = connection.execute(
            """INSERT INTO routers
               (uuid, name, model, firmware, ram_mb, mac_address, ssh_port,
                public_key, router_ssh_host_key, token_digest, notes, public_ip,
                agent_protocol, created_at, last_seen)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                pending["uuid"],
                pending["name"] or "Recovered OpenWrt",
                pending["model"],
                pending["firmware"],
                pending["ram_mb"],
                pending["mac_address"],
                reverse_port,
                pending["public_key"],
                pending["router_ssh_host_key"],
                pending["token_digest"],
                pending["notes"],
                pending["public_ip"],
                pending["agent_protocol"],
                now,
                now,
            ),
        )
        for name, local_port in (("web", 80), ("v2raya", 2017), ("nfqws2", 8090)):
            connection.execute(
                "INSERT INTO services (router_id, name, local_port, enabled) VALUES (?, ?, ?, 0)",
                (cursor.lastrowid, name, local_port),
            )
        connection.execute(
            "UPDATE pending_connections SET status = 'accepted' WHERE id = ?",
            (connection_id,),
        )
        sync_authorized_keys(settings.authorized_keys_file, _all_key_rows(connection))
    record_event(
        database,
        "warning" if not pending["trusted"] else "info",
        "pending_connection",
        f"device recovery accepted; trusted={bool(pending['trusted'])}, reverse_port={reverse_port}",
        pending["uuid"],
    )
    return {"status": "accepted", "uuid": pending["uuid"], "reverse_port": reverse_port}


@router.delete(
    "/pending-connections/{connection_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(_require_engineer)],
)
def reject_pending_connection(connection_id: int, request: Request):
    with request.app.state.database.connect() as connection:
        cursor = connection.execute(
            "UPDATE pending_connections SET status = 'rejected' WHERE id = ? AND status = 'pending'",
            (connection_id,),
        )
        if cursor.rowcount == 0:
            raise HTTPException(404, "pending connection not found")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch(
    "/{router_uuid}",
    dependencies=[Depends(_require_engineer)],
)
def rename_router(router_uuid: str, payload: RenameRouterRequest, request: Request):
    request.app.state.session_manager.rename_router(router_uuid, payload.hostname)
    return {"hostname": payload.hostname}


@router.put(
    "/{router_uuid}/notes",
    dependencies=[Depends(_require_engineer)],
)
def update_router_notes(router_uuid: str, payload: RouterNotesRequest, request: Request):
    with request.app.state.database.connect() as connection:
        cursor = connection.execute(
            "UPDATE routers SET notes = ? WHERE uuid = ?",
            (payload.notes.strip(), router_uuid),
        )
        if cursor.rowcount == 0:
            raise HTTPException(404, "router not found")
    return {"notes": payload.notes.strip()}


@router.delete(
    "/{router_uuid}",
    dependencies=[Depends(_require_engineer)],
)
def delete_router(router_uuid: str, request: Request):
    database = request.app.state.database
    with database.connect() as connection:
        row = connection.execute(
            """SELECT id, uuid, name, model, firmware, ram_mb, mac_address,
                      ssh_port, public_key, router_ssh_host_key, token_digest,
                      notes, public_ip, agent_protocol, created_at, last_seen
               FROM routers WHERE uuid = ?""",
            (router_uuid,),
        ).fetchone()
        if not row:
            raise HTTPException(404, "router not found")
        sessions = connection.execute(
            "SELECT id FROM support_sessions WHERE router_id = ? AND status = 'active'",
            (row["id"],),
        ).fetchall()
    for session in sessions:
        request.app.state.session_manager.stop(session["id"])
    agent_removal_requested = request.app.state.session_manager.disconnect_router_agent(
        router_uuid, row["ssh_port"], row["router_ssh_host_key"]
    )
    with database.connect() as connection:
        # Serialise the whole revoke-and-delete step: sqlite3 opens an implicit
        # transaction on the first statement below, so this has to come first.
        connection.execute("BEGIN IMMEDIATE")
        now = _now().isoformat()
        connection.execute(
            """INSERT INTO pending_connections
               (uuid, status, trusted, name, model, firmware, ram_mb,
                mac_address, public_key, router_ssh_host_key, token_digest,
                preferred_ssh_port, notes, public_ip, agent_protocol,
                first_seen, last_seen, attempt_count)
               VALUES (?, 'revoked', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
               ON CONFLICT(uuid) DO UPDATE SET
                 status = 'revoked', trusted = 1, name = excluded.name,
                 model = excluded.model, firmware = excluded.firmware,
                 ram_mb = excluded.ram_mb, mac_address = excluded.mac_address,
                 public_key = excluded.public_key,
                 router_ssh_host_key = excluded.router_ssh_host_key,
                 token_digest = excluded.token_digest,
                 preferred_ssh_port = excluded.preferred_ssh_port,
                 notes = excluded.notes, public_ip = excluded.public_ip,
                 agent_protocol = excluded.agent_protocol,
                 first_seen = excluded.first_seen, last_seen = excluded.last_seen,
                 attempt_count = 0""",
            (
                row["uuid"],
                row["name"],
                row["model"],
                row["firmware"],
                row["ram_mb"],
                row["mac_address"],
                row["public_key"],
                row["router_ssh_host_key"],
                row["token_digest"],
                row["ssh_port"],
                row["notes"],
                row["public_ip"],
                row["agent_protocol"],
                now,
                now,
            ),
        )
        # Stopping support takes seconds, so a session can be started while the
        # agent is being disconnected. Its row would vanish through
        # ON DELETE CASCADE and the ssh forward would keep running with no row
        # left to stop it, so the last check and the delete share this
        # transaction.
        leftover_sessions = [
            session["id"]
            for session in connection.execute(
                """SELECT id FROM support_sessions
                   WHERE router_id = ? AND status = 'active'""",
                (row["id"],),
            ).fetchall()
        ]
        connection.execute("DELETE FROM routers WHERE id = ?", (row["id"],))
        sync_authorized_keys(
            request.app.state.settings.authorized_keys_file,
            _all_key_rows(connection),
        )
    # Process cleanup happens after the commit so the write lock is not held
    # while signals are delivered; stop() works from in-memory state.
    for session_id in leftover_sessions:
        request.app.state.session_manager.stop(session_id)
    logger.info(
        "router connection deleted router_uuid=%s router_id=%s reverse_port=%s",
        router_uuid,
        row["id"],
        row["ssh_port"],
    )
    record_event(
        database,
        "warning",
        "registration",
        f"device connection deleted; reverse_port={row['ssh_port']}",
        router_uuid,
    )
    return {
        "status": "deleted",
        "agent_removal": "requested" if agent_removal_requested else "offline",
    }
