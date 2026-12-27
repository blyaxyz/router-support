"""File transfers through the server's OpenSSH client."""

import hashlib
import os
import re
import secrets
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from backend.auth import require_engineer
from backend.event_log import record_event
from backend.services.maintenance import remote

router = APIRouter(tags=["transfers"], dependencies=[Depends(require_engineer)])
MAX_MIB = 64
MAX_BYTES = MAX_MIB * 1024 * 1024
TRANSFER_TIMEOUT = 120


def copy_file(manager, uuid, session_id, source, target, mode, job=None):
    for legacy in [False, True] if mode == "auto" else [mode == "legacy"]:
        current, base = manager.access_spec(uuid, scp=True)
        if current != session_id:
            raise HTTPException(409, "Сессия поддержки изменилась")
        command = [*base, "-B"]
        if legacy:
            command.append("-O")
        command.extend([str(source), f"root@127.0.0.1:{target}"])
        try:
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
                env={**os.environ, "LC_ALL": "C"},
            )
        except OSError as exc:
            raise HTTPException(502, "Не удалось запустить scp на сервере") from exc
        try:
            if not manager.register_child(session_id, process):
                raise HTTPException(409, "Сессия поддержки завершена")
            deadline = time.monotonic() + TRANSFER_TIMEOUT
            while True:
                if job and job["cancel"]:
                    raise HTTPException(409, "Передача отменена")
                try:
                    _, error = process.communicate(timeout=1 if job else TRANSFER_TIMEOUT)
                    break
                except subprocess.TimeoutExpired:
                    if not job or time.monotonic() >= deadline:
                        raise
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(504, "Превышено время передачи SCP") from exc
        finally:
            manager.terminate_process(process)
            manager.unregister_child(session_id, process)
            process.stderr.close()
        if process.returncode == 0:
            return "scp -O" if legacy else "scp"
        detail = error.decode(errors="replace").lower()
        unavailable = any(
            marker in detail
            for marker in (
                "subsystem request failed",
                "sftp-server: not found",
                "sftp-server: no such file or directory",
            )
        )
        if mode != "auto" or legacy or not unavailable:
            hint = " Если на роутере нет SFTP, выберите scp -O." if not legacy else ""
            raise HTTPException(
                502, "Не удалось передать файл. Проверьте SSH и место в /tmp." + hint
            )


@router.post("/api/routers/{router_uuid}/transfers/{ident}")
def transfer_progress(router_uuid: str, ident: str, request: Request, cancel: bool = False):
    manager = request.app.state.session_manager
    sid, _ = manager.access_spec(router_uuid, scp=True)
    job = manager.transfers.get((sid, ident))
    if not job:
        return {"stage": "waiting", "bytes": 0}
    if cancel:
        job["cancel"] = True
        return {"stage": "cancelled"}
    if job["stage"] == "sending":
        size = remote(
            manager, router_uuid, f"stat -c %s {job['target']} 2>/dev/null || echo 0", timeout=5
        ).strip()
        if size.isdigit():
            job["bytes"] = int(size)
    return {"stage": job["stage"], "bytes": job["bytes"]}


@router.delete("/api/routers/{router_uuid}/files/{name}")
def remove_upload(router_uuid: str, name: str, request: Request):
    if not re.fullmatch(r"support-[a-f0-9]{16}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}", name):
        raise HTTPException(400, "Можно удалить только загрузки поддержки")
    manager = request.app.state.session_manager
    with manager.database.connect() as db:
        row = db.execute(
            """SELECT f.router_id FROM temporary_uploads f JOIN routers r ON r.id=f.router_id
                    WHERE r.uuid=? AND f.name=?""",
            (router_uuid, name),
        ).fetchone()
    if not row:
        raise HTTPException(404, "Нет записи о загрузке")
    remote(manager, router_uuid, f"cd /tmp && test -f {name} && test ! -L {name} && rm {name}")
    with manager.database.connect() as db:
        db.execute("DELETE FROM temporary_uploads WHERE router_id=? AND name=?", (row[0], name))
    return {"removed": True}


@router.post("/api/routers/{router_uuid}/scp")
async def upload(
    router_uuid: str,
    request: Request,
    filename: str = Query(pattern=r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$"),
    transfer_id: str | None = Query(None, pattern=r"^[a-f0-9-]{36}$"),
    mode: Literal["auto", "standard", "legacy"] = "auto",
):
    if request.headers.get("content-type") != "application/octet-stream":
        raise HTTPException(415, "Ожидается двоичный файл")
    manager = request.app.state.session_manager
    session_id, _ = await run_in_threadpool(manager.access_spec, router_uuid, scp=True)
    target = f"/tmp/support-{secrets.token_hex(8)}-{filename}"
    digest = hashlib.sha256()
    size = 0
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory) / "upload"
        with source.open("wb") as stream:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_BYTES:
                    raise HTTPException(413, f"Максимальный размер файла — {MAX_MIB} МиБ")
                if chunk:
                    digest.update(chunk)
                    await run_in_threadpool(stream.write, chunk)
        if not size:
            raise HTTPException(400, "Пустой файл")
        inventory = await run_in_threadpool(files, router_uuid, request)
        if inventory["free"] < size + 1024 * 1024:
            raise HTTPException(413, "Недостаточно места в /tmp с учётом резерва 1 МиБ")
        source.chmod(0o600)
        key = (session_id, transfer_id)
        job = None
        if transfer_id:
            if key in manager.transfers:
                raise HTTPException(409, "Передача уже запущена")
            job = {"cancel": False, "target": target, "stage": "sending", "bytes": 0}
            manager.transfers[key] = job
        verified = False
        try:
            method = await run_in_threadpool(
                copy_file, manager, router_uuid, session_id, source, target, mode, job
            )
            if job:
                job.update(stage="checking", bytes=size)
                checksum = await run_in_threadpool(
                    remote,
                    manager,
                    router_uuid,
                    f"if command -v sha256sum >/dev/null; then sha256sum {target}; else echo unavailable; fi",
                    timeout=60,
                )
                if checksum.strip() != b"unavailable":
                    if not checksum.strip() or checksum.split()[0] != digest.hexdigest().encode():
                        raise HTTPException(502, "Контрольная сумма файла не совпала")
                    verified = True
            with manager.database.connect() as db:
                db.execute(
                    "INSERT OR REPLACE INTO temporary_uploads SELECT id,?,? FROM routers WHERE uuid=?",
                    (Path(target).name, int(time.time()), router_uuid),
                )
                db.execute(
                    "DELETE FROM temporary_uploads WHERE stamp<?", (int(time.time()) - 172800,)
                )
        except HTTPException as exc:
            record_event(
                manager.database,
                "warning",
                "scp",
                f"session_id={session_id}, upload failed ({exc.status_code})",
                router_uuid,
            )
            raise
        finally:
            if job:
                manager.transfers.pop(key, None)
    record_event(
        manager.database,
        "info",
        "scp",
        f"session_id={session_id}, method={method}, bytes={size}",
        router_uuid,
    )
    return {"path": target, "bytes": size, "method": method, "verified": verified}


@router.get("/api/routers/{router_uuid}/files")
def files(router_uuid: str, request: Request):
    output = (
        remote(
            request.app.state.session_manager,
            router_uuid,
            """
cd /tmp || exit 1
df -k . | awk 'END{print $(NF-2)}'
for name in *; do
    case "$name" in *[!A-Za-z0-9._-]*|-*) continue ;; esac
    [ -f "$name" ] && [ ! -L "$name" ] || continue
    stat -c '%s %Y %n' "$name"
done | head -n 300
""",
        )
        .decode(errors="replace")
        .splitlines()
    )
    if not output or not output[0].isdigit():
        raise HTTPException(502, "Не удалось проверить место в /tmp")
    with request.app.state.database.connect() as db:
        owned = {
            x[0]
            for x in db.execute(
                "SELECT f.name FROM temporary_uploads f JOIN routers r ON r.id=f.router_id WHERE r.uuid=?",
                (router_uuid,),
            )
        }
    entries = []
    for line in output[1:]:
        size, _, name = line.partition(" ")
        stamp, sep, filename = name.partition(" ")
        if sep and not stamp.isdigit():
            continue
        if sep:
            name = filename
        if size.isdigit() and re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,180}", name):
            item = {"name": name, "bytes": int(size)}
            if sep:
                item["stamp"] = int(stamp)
            if name in owned:
                item["owned"] = True
            entries.append(item)
    return {"free": int(output[0]) * 1024, "files": entries}


@router.get("/api/routers/{router_uuid}/download")
def download(
    router_uuid: str,
    request: Request,
    name: str = Query(pattern=r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,180}$"),
):
    data = remote(
        request.app.state.session_manager,
        router_uuid,
        f"cd /tmp && test -f {name} && test ! -L {name} && head -c {MAX_BYTES + 1} {name}",
        timeout=TRANSFER_TIMEOUT,
    )
    if len(data) > MAX_BYTES:
        raise HTTPException(413, f"Файл больше {MAX_MIB} МиБ")
    return Response(
        data,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
