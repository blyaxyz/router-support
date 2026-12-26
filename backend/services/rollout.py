"""Serial, explicitly requested upgrades of the agent executable only."""

import asyncio
import base64
import logging
import os
import time
from datetime import datetime

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import HTTPException

from backend.event_log import log_job
from backend.services import server_update
from backend.services.maintenance import remote, snapshot
from backend.services.releases import REPOSITORY, TAG, number

STAGE = """
set -eu
umask 077
cd /usr/sbin
grep -q 'router-support.previous' /etc/init.d/router-support || exit 1
[ ! -e router-support.previous ] || exit 1
tmp=$(mktemp ./router-support.new.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
[ "$(wc -c <"$tmp")" -eq SIZE ] && sh -n "$tmp" || exit 1
chmod 0755 "$tmp"
# Reserve .previous exclusively, including against a simultaneous local update.
ln router-support router-support.previous
if ! (rm -f router-support.rollback && echo 'JOB_RECEIPT' > router-support.pending &&
      mv "$tmp" router-support); then
    rm -f router-support.previous router-support.pending
    exit 1
fi
"""
RESTART = "/etc/init.d/router-support restart"
READ_RECEIPT = "cat /usr/sbin/router-support.rollback 2>/dev/null || true"


def receipt(job):
    # The version here is the pre-upgrade version, reported again after rollback.
    if not number(job["agent_version"]) or not number(job["version"]):
        raise ValueError("Missing original agent version")
    return f"{job['id']}:{job['version']}:{job['agent_version']}"


def confirm_rollback(manager, job):
    # Never hold the SQLite write lock while waiting for the router.
    try:
        proof = remote(manager, job["uuid"], READ_RECEIPT, session=False, timeout=8)
        if not proof or proof.strip() != receipt(job).encode():
            return
    except (HTTPException, OSError, ValueError):
        return
    with manager.database.connect() as db:
        updated = db.execute(
            """UPDATE releases_queue SET status='rollback',detail=?,changed=?
            WHERE id=? AND status='verifying' AND changed=? AND router_id IN
            (SELECT id FROM routers WHERE uuid=? AND agent_version=?)""",
            (
                "Роутер подтвердил возврат к " + job["agent_version"],
                int(time.time()),
                job["id"],
                job["changed"],
                job["uuid"],
                job["agent_version"],
            ),
        )
        if updated.rowcount:
            log_job(db, job["id"])


def public_key():
    key = os.getenv("ROUTER_SUPPORT_RELEASE_KEY") or "NoqUHHKZm1ZXtQ4HD0NVRMMcEbvQSV2WRVV2/UsbdGg="
    try:
        return (
            Ed25519PublicKey.from_public_bytes(base64.b64decode(key, validate=True))
            if key
            else None
        )
    except ValueError:
        logging.getLogger("uvicorn.error").error("Invalid ROUTER_SUPPORT_RELEASE_KEY")
        return None


def verify(key, tag, body, signature):
    match = TAG.fullmatch(tag)
    if not match or match[1] == "server-" or not key or len(body) > 512 * 1024:
        raise ValueError("Invalid agent release")
    key.verify(signature, tag.encode() + b"\n" + body)
    if f'AGENT_VERSION="{match[2]}"'.encode() not in body.splitlines():
        raise ValueError("Unexpected version")
    return body


def artifact(tag):
    root = f"https://github.com/{REPOSITORY}/releases/download/{tag}/router-support"
    with httpx.Client(timeout=20, follow_redirects=True) as client:
        parts = []
        for url, maximum in [(root + ".sig", 64), (root, 512 * 1024)]:
            data = bytearray()
            with client.stream("GET", url) as response:
                response.raise_for_status()
                for chunk in response.iter_bytes():
                    data.extend(chunk)
                    if len(data) > maximum:
                        raise ValueError("Release too large")
            parts.append(bytes(data))
    return verify(public_key(), tag, parts[1], parts[0])


def finish(db, job, status, detail):
    db.execute(
        "UPDATE releases_queue SET status=?,detail=?,changed=? WHERE id=?",
        (status, detail, int(time.time()), job["id"]),
    )
    log_job(db, job["id"])


def tick(manager, checker):
    now = time.time()
    chosen = None
    awaiting_proof = []
    with manager.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if server_update.running():
            return
        jobs = db.execute("""SELECT q.*,r.uuid,r.ssh_port,r.last_seen,r.agent_version,e.consent,e.approved,
            EXISTS(SELECT 1 FROM support_sessions s WHERE s.router_id=r.id AND s.status='active') busy
            FROM releases_queue q JOIN routers r ON r.id=q.router_id LEFT JOIN equipment e ON e.router_id=r.id
            WHERE q.status IN ('queued','installing','verifying') ORDER BY q.id""").fetchall()
        busy = any(row["status"] != "queued" for row in jobs)
        for job in jobs:
            seen = datetime.fromisoformat(job["last_seen"]).timestamp()
            online = (
                now - seen < manager.settings.heartbeat_timeout_seconds
                and manager.tunnel_is_listening(job["ssh_port"])
            )
            if job["status"] != "queued":
                if online and job["agent_version"] == job["version"] and seen > job["changed"] + 30:
                    finish(db, job, "done", "Версия и туннель подтверждены")
                elif now - job["changed"] > 300:
                    finish(
                        db,
                        job,
                        "failed",
                        "Нет подтверждения установки или отката. Проверьте службу на роутере",
                    )
                elif (
                    job["status"] == "verifying"
                    and online
                    and seen > job["changed"] + 150
                    and job["agent_version"] != job["version"]
                ):
                    awaiting_proof.append(job)
                continue
            if (
                job["actor"] != "bootstrap"
                and not db.execute(
                    "SELECT 1 FROM accounts WHERE name=? AND role='admin' AND (expires=0 OR expires>?)",
                    (job["actor"], now),
                ).fetchone()
            ):
                finish(db, job, "cancelled", "Истёк доступ автора")
            elif now - job["stamp"] > 7 * 86400:
                finish(db, job, "expired", "Истёк срок ожидания")
            elif busy or not checker.agent or checker.error or chosen or not online or job["busy"]:
                continue
            elif checker.agent.tag != job["tag"] or not checker.agent.newer_than(
                job["agent_version"]
            ):
                finish(db, job, "cancelled", "Изменилась версия")
            elif job["consent"] and (job["approved"] or 0) <= now:
                continue
            else:
                chosen = job
                finish(db, job, "installing", "Проверка подписи и резервная копия")
    for job in awaiting_proof:
        confirm_rollback(manager, job)
    if not chosen:
        return
    uuid = chosen["uuid"]
    try:
        body = artifact(chosen["tag"])
        snapshot(manager, uuid, chosen["actor"], "Перед обновлением", session=False)
        script = STAGE.replace("SIZE", str(len(body))).replace("JOB_RECEIPT", receipt(chosen))
        remote(manager, uuid, script, data=body, session=False)
        with manager.database.connect() as db:
            finish(db, chosen, "verifying", "Ожидается перезапуск и подтверждение версии")
        try:
            remote(manager, uuid, RESTART, session=False)
        except Exception:
            with manager.database.connect() as db:
                db.execute(
                    """UPDATE releases_queue SET detail=? WHERE id=? AND status='verifying'""",
                    ("Перезапуск не подтверждён. Ожидается ответ роутера", chosen["id"]),
                )
            # Restarting the reverse tunnel normally disconnects this command.
            logging.getLogger("uvicorn.error").info(
                "Awaiting agent heartbeat after restart %s", uuid
            )
    except Exception as exc:
        with manager.database.connect() as db:
            finish(db, chosen, "failed", "Установка прервана · " + type(exc).__name__)


async def worker(manager, checker, ready):
    while True:
        try:
            await asyncio.to_thread(tick, manager, checker)
        except Exception:
            logging.getLogger("uvicorn.error").exception("Agent queue failed")
        try:
            await asyncio.wait_for(ready.wait(), timeout=15)
        except TimeoutError:
            pass
        ready.clear()
