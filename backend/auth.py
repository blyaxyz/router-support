from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from typing import Annotated

import pyotp
from fastapi import Header, HTTPException, Request, status

from backend.config import Settings
from backend.security import secrets_match, token_digest
from backend.vault import vault

ENGINEER_COOKIE = "router_support_engineer"
ENGINEER_COOKIE_SECONDS = 12 * 60 * 60


def _signature(expires_at: int, settings: Settings) -> str:
    message = f"{expires_at}:{settings.engineer_token}".encode()
    return hmac.new(settings.device_token_pepper.encode(), message, hashlib.sha256).hexdigest()


def issue_engineer_cookie(settings: Settings) -> str:
    expires_at = int(time.time()) + ENGINEER_COOKIE_SECONDS
    return f"{expires_at}.{_signature(expires_at, settings)}"


def valid_engineer_cookie(value: str | None, settings: Settings) -> bool:
    if not value:
        return False
    try:
        raw_expiry, supplied_signature = value.split(".", 1)
        expires_at = int(raw_expiry)
    except (TypeError, ValueError):
        return False
    if expires_at < int(time.time()):
        return False
    return secrets_match(supplied_signature, _signature(expires_at, settings))


def engineer_authorized(request: Request, authorization: str | None = None) -> bool:
    settings = request.app.state.settings
    if authorization and authorization.startswith("Bearer "):
        token = authorization.removeprefix("Bearer ").strip()
        if secrets_match(token, settings.engineer_token):
            return True
    return valid_engineer_cookie(request.cookies.get(ENGINEER_COOKIE), settings)


def require_engineer(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> None:
    actor = identify(request, authorization)
    if not actor:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "engineer access denied")
    request.state.actor = actor
    authorize(request, actor)


def identify(request, authorization=None):
    if os.getenv("ROUTER_SUPPORT_NAMED_ONLY") != "1" and engineer_authorized(
        request, authorization
    ):
        return dict(name="bootstrap", role="admin", scope=None, expires=0)
    value = request.cookies.get(ENGINEER_COOKIE, "")
    if not value.startswith("user:"):
        return None
    now = int(time.time())
    digest = token_digest(value, request.app.state.settings.device_token_pepper)
    with request.app.state.database.connect() as db:
        row = db.execute(
            """SELECT a.name,a.role,a.scope,a.expires FROM accounts a
                          JOIN logins l ON a.name=l.name WHERE l.digest=? AND l.expires>?
                          AND (a.expires=0 OR a.expires>?)""",
            (digest, now, now),
        ).fetchone()
    return dict(row) if row else None


def named_login(request, supplied):
    settings = request.app.state.settings
    code = request.headers.get("x-otp", "")
    if len(code) != 6 or not code.isascii() or not code.isdigit():
        return None
    now = int(time.time())
    with request.app.state.database.connect() as db:
        row = db.execute(
            "SELECT * FROM accounts WHERE digest=? AND (expires=0 OR expires>?)",
            (token_digest(supplied, settings.device_token_pepper), now),
        ).fetchone()
        if not row:
            return None
        secret = vault(settings, "totp").decrypt(row["otp"]).decode()
        if not pyotp.TOTP(secret).verify(code, for_time=now):
            return None
        if not db.execute(
            "UPDATE accounts SET last_step=? WHERE name=? AND last_step<?",
            (now // 30, row["name"], now // 30),
        ).rowcount:
            return None
        value = "user:" + secrets.token_urlsafe(32)
        db.execute("DELETE FROM logins WHERE expires<=?", (now,))
        db.execute(
            "INSERT INTO logins VALUES (?,?,?)",
            (
                token_digest(value, settings.device_token_pepper),
                row["name"],
                now + ENGINEER_COOKIE_SECONDS,
            ),
        )
        request.state.actor = dict(name=row["name"])
        return value


# Named accounts default to deny for new endpoints. A scoped account sees only its router.
READ = {
    "internet_history",
    "timeline",
    "check_ssh",
    "profile",
    "list_routers",
    "get_router",
    "history",
    "list_active_sessions",
    "list_sessions",
    "list_pending_connections",
    "status",
    "desk_status",
    "reliability",
    "telemetry",
    "reports",
}
WORK = {
    "network_state",
    "rename_station",
    "purge_stations",
    "queue_action",
    "cancel_action",
    "tasks_page",
    "wifi_card",
    "task_decision",
    "action_list",
    "repair_ssh",
    "start_support",
    "extend_support",
    "remove_upload",
    "transfer_progress",
    "stop_support",
    "create_terminal_ticket",
    "upload",
    "files",
    "download",
    "update_router_notes",
    "diagnose",
    "backup",
    "snapshots",
    "compare",
    "rename_router",
}
GLOBAL = {
    "file_list",
    "file_save",
    "file_fetch",
    "file_remove",
    "client_import",
    "customers",
    "save_customer",
    "add_case",
    "customer_cases",
    "ticket_list",
    "edit_case",
    "accept_alert",
}


def authorize(request, actor):
    action = request.scope["endpoint"].__name__
    uuid = request.path_params.get("router_uuid")
    role, scope = actor["role"], actor["scope"]
    if role != "admin":
        allowed = action in READ or (
            role == "engineer" and (action in WORK or (action in GLOBAL and not scope))
        )
        if not allowed or (scope and uuid and scope != uuid):
            raise HTTPException(403, "Недостаточно прав")
    with request.app.state.database.connect() as db:
        if action in {"stop_support", "restore"} or (
            action in WORK
            and action
            not in {
                "start_support",
                "update_router_notes",
                "tasks_page",
                "action_list",
                "cancel_action",
                "repair_ssh",
            }
            and (
                role != "admin"
                or action
                in {
                    "network_state",
                    "rename_station",
                    "purge_stations",
                    "task_decision",
                    "wifi_card",
                    "queue_action",
                    "create_terminal_ticket",
                    "upload",
                    "download",
                    "files",
                    "remove_upload",
                    "transfer_progress",
                    "extend_support",
                    "diagnose",
                    "backup",
                }
            )
        ):
            row = db.execute(
                """SELECT r.uuid,o.actor FROM support_sessions s
                JOIN routers r ON r.id=s.router_id LEFT JOIN support_owners o ON o.session_id=s.id
                WHERE s.status='active' AND (s.id=? OR r.uuid=?)""",
                (request.path_params.get("session_id"), uuid),
            ).fetchone()
            if (role != "admin" or (action != "stop_support" and row and row["actor"])) and (
                not row or row["actor"] != actor["name"] or (scope and scope != row["uuid"])
            ):
                raise HTTPException(403, "Требуется ваша сессия поддержки")
        if action in {
            "start_support",
            "rename_router",
            "delete_router",
            "repair_ssh",
            "queue_action",
            "network_state",
        }:
            row = db.execute(
                """SELECT e.consent,e.approved FROM equipment e JOIN routers r
                              ON r.id=e.router_id WHERE r.uuid=?""",
                (uuid,),
            ).fetchone()
            if row and row["consent"] and row["approved"] <= time.time():
                raise HTTPException(
                    409, "Владелец должен выполнить router-support approve на роутере"
                )
