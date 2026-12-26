import difflib
import io
import socket
import ssl
import tarfile
import time

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from backend.auth import require_engineer
from backend.services.maintenance import DIAGNOSTICS, redact, remote, snapshot, unpack
from backend.vault import vault

router = APIRouter(prefix="/api", dependencies=[Depends(require_engineer)])


@router.get("/certificate")
def certificate(request: Request):
    domain = request.app.state.settings.public_base_domain
    try:
        with socket.create_connection((domain, 443), timeout=5) as conn:
            with ssl.create_default_context().wrap_socket(conn, server_hostname=domain) as tls:
                expires = ssl.cert_time_to_seconds(tls.getpeercert()["notAfter"])
    except (OSError, KeyError) as exc:
        raise HTTPException(502, "Сертификат не прошёл проверку или сервер недоступен") from exc
    return {"domain": domain, "expires": expires, "days": int((expires - time.time()) // 86400)}


@router.post("/routers/{router_uuid}/diagnostics")
def diagnose(router_uuid: str, request: Request):
    output = remote(request.app.state.session_manager, router_uuid, DIAGNOSTICS)
    text = redact(output[:32000].decode(errors="replace"))
    with request.app.state.database.connect() as db:
        db.execute(
            """INSERT INTO reports(router_id,stamp,actor,report)
            SELECT id,?,?,? FROM routers WHERE uuid=?""",
            (int(time.time()), request.state.actor["name"], text, router_uuid),
        )
        db.execute(
            """DELETE FROM reports WHERE router_id=(SELECT id FROM routers WHERE uuid=?)
            AND id NOT IN (SELECT id FROM reports WHERE router_id=(SELECT id FROM routers WHERE uuid=?)
            ORDER BY id DESC LIMIT 20)""",
            (router_uuid, router_uuid),
        )
    return {"report": text}


@router.get("/routers/{router_uuid}/diagnostics")
def reports(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(row)
            for row in db.execute(
                """SELECT stamp,actor,report FROM reports
                  WHERE router_id=(SELECT id FROM routers WHERE uuid=?) ORDER BY id DESC""",
                (router_uuid,),
            )
        ]


@router.get("/routers/{router_uuid}/backups")
def snapshots(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(row)
            for row in db.execute(
                """SELECT id,stamp,actor,reason FROM snapshots
                  WHERE router_id=(SELECT id FROM routers WHERE uuid=?) ORDER BY id DESC""",
                (router_uuid,),
            )
        ]


@router.post("/routers/{router_uuid}/backups")
def backup(router_uuid: str, request: Request):
    return {
        "id": snapshot(
            request.app.state.session_manager, router_uuid, request.state.actor["name"], "Вручную"
        )
    }


def load(request, uuid, ident):
    with request.app.state.database.connect() as db:
        row = db.execute(
            """SELECT payload,source_uuid FROM snapshots WHERE id=? AND
                         router_id=(SELECT id FROM routers WHERE uuid=?)""",
            (ident, uuid),
        ).fetchone()
    if not row:
        raise HTTPException(404, "Копия не найдена")
    try:
        context = "config/" + (row["source_uuid"] or uuid)
        return unpack(vault(request.app.state.settings, context).decrypt(row["payload"]))
    except InvalidToken as exc:
        raise HTTPException(422, "Не удалось проверить целостность копии") from exc


@router.get("/routers/{router_uuid}/compare")
def compare(router_uuid: str, request: Request, first: int, second: int):
    a, b = load(request, router_uuid, first), load(request, router_uuid, second)
    lines = []
    for name in sorted(a.keys() | b.keys()):
        old, new = (redact(d.get(name, b"").decode(errors="replace")).splitlines() for d in (a, b))
        lines.extend(
            difflib.unified_diff(old, new, f"{first}/{name}", f"{second}/{name}", lineterm="")
        )
    return {"diff": "\n".join(lines)[:100000]}


class Confirm(BaseModel):
    confirm: str


@router.post("/routers/{router_uuid}/restore/{ident}")
def restore(router_uuid: str, ident: int, data: Confirm, request: Request):
    if data.confirm != router_uuid:
        raise HTTPException(422, "Подтвердите UUID")
    files = load(request, router_uuid, ident)
    manager = request.app.state.session_manager
    before = snapshot(manager, router_uuid, request.state.actor["name"], "Перед восстановлением")
    # Rebuild an archive containing only plain UCI files with fixed names and modes.
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as archive:
        for name, content in files.items():
            entry = tarfile.TarInfo(name)
            entry.mode, entry.size = 0o600, len(content)
            archive.addfile(entry, io.BytesIO(content))
    remote(
        manager,
        router_uuid,
        """
set -eu
dir=$(mktemp -d /etc/config/.restore.XXXXXX)
trap 'rm -rf "$dir"' EXIT
(cd "$dir" && tar -xf -)
for file in "$dir"/*; do uci -c "$dir" show "${file##*/}" >/dev/null; done
for file in "$dir"/*; do mv -f "$file" "/etc/config/${file##*/}"; done
""",
        data=buf.getvalue(),
    )
    return {"previous": before}
