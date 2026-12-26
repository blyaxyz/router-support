"""Small fixed protocol between the panel and an independent systemd installer."""

import asyncio
import fcntl
import json
import os
import socket
import subprocess
import time
from pathlib import Path

import httpx
from fastapi import HTTPException

from backend import __version__
from backend.services.releases import TAG, fetch_releases, number

SOCKET = Path("/run/router-support-update.sock")
STATE = Path("/run/router-support-update.json")
LOCK = Path("/run/router-support-panel-update.lock")
UPDATER = "/opt/router-support/deploy/verified-server-update.sh"
ACTIVE = {"checking", "installing"}


def running():
    try:
        with LOCK.open() as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        pass
    return False


def status():
    try:
        job = json.loads(STATE.read_text())
    except (FileNotFoundError, ValueError):
        return None
    if job["status"] in ACTIVE and not running():
        job["status"] = "failed"
        job["detail"] = "Служба обновления прервана. Проверьте журнал systemd."
    return job


def start(tag):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(8)
        try:
            client.connect(str(SOCKET))
            client.sendall(tag.encode("ascii"))
            client.shutdown(socket.SHUT_WR)
            with client.makefile("rb") as response:
                ack = response.readline(64)
        except OSError as exc:
            raise HTTPException(
                503,
                "Нет ответа службы обновления. Проверьте router-support-update.socket и состояние установки.",
            ) from exc
    if ack != b"accepted\n":
        raise HTTPException(
            409, "Обновление уже выполняется или версия устарела. Проверьте релизы."
        )
    return status()


def save(tag, state, detail):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(dict(tag=tag, status=state, detail=detail, changed=int(time.time()))))
    tmp.chmod(0o644)
    tmp.replace(STATE)


def install(conn):
    # No command, URL, credentials or filesystem path can be supplied by the panel.
    conn.settimeout(8)
    with conn.makefile("rb") as stream:
        tag = stream.read(80).decode("ascii")
    match = TAG.fullmatch(tag)
    if not match or match[1] == "openwrt-agent-" or number(match[2]) <= number(__version__):
        conn.sendall(b"invalid\n")
        return
    with LOCK.open("a") as lock:
        LOCK.chmod(0o644)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            conn.sendall(b"busy\n")
            return
        save(tag, "checking", "Проверяем выбранный выпуск на GitHub")
        try:
            conn.sendall(b"accepted\n")
            latest = asyncio.run(fetch_releases()).get("server")
            if not latest or latest.tag != tag:
                save(tag, "failed", "Список релизов изменился. Проверьте версии заново.")
                return
            save(
                tag,
                "installing",
                "Проверка подписи, резервная копия и установка. Панель перезапустится.",
            )
            subprocess.run(["/bin/bash", UPDATER, tag], check=True, stdin=subprocess.DEVNULL)
            response = httpx.get("http://127.0.0.1:8000/healthz", trust_env=False, timeout=10)
            response.raise_for_status()
            if response.json().get("version") != latest.version:
                save(tag, "failed", "Сервер не подтвердил новую версию. Проверьте службу API.")
                return
            save(tag, "done", "Сервер обновлён до " + latest.version)
        except (OSError, ValueError, httpx.HTTPError, subprocess.SubprocessError):
            save(
                tag,
                "failed",
                "Не удалось подтвердить обновление. Проверьте журнал router-support-update@*.service на VPS.",
            )
            raise


if __name__ == "__main__":
    from backend.update_cli import CONFIG

    for line in CONFIG.read_text().splitlines():
        if line.startswith("ROUTER_SUPPORT_CHANNEL="):
            os.environ["ROUTER_SUPPORT_CHANNEL"] = line.partition("=")[2].strip().strip("\"'")
    with socket.socket(fileno=0) as connection:
        install(connection)
