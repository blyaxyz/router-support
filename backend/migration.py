"""One-way transfer between two operator-managed installations. CLI only."""

from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import closing, contextmanager

import httpx
from cryptography.hazmat.primitives.serialization import load_ssh_public_key

from backend import __version__
from backend.authorized_keys import sync_authorized_keys

ROOT = Path("/opt/router-support")
CONF = Path("/etc/router-support")
DATA = ROOT / "data"
DB = "router-support.db"
ENV = "backend.env"
PREFIX = "ROUTER_SUPPORT_"
LOCAL = "http://127.0.0.1:8000"
PRIVATE = ("BOOTSTRAP_TOKEN", "ENGINEER_TOKEN", "TOKEN_PEPPER")
POLICY = (
    "NAMED_ONLY",
    "CHANNEL",
    "RELEASE_KEY",
    "RELEASE_INTERVAL_HOURS",
    "SESSION_SECONDS",
    "HEARTBEAT_TIMEOUT",
)
PAYLOAD = {DB, "support_key", "support_key.pub", "router_known_hosts"}
PAUSE = "migration-pause"
MARKER = "migration-proof"
OFFER = "migration-offer"
SERVICE = "router-support.service"


class MigrationError(Exception):
    pass


def require(ok, message):
    if not ok:
        raise MigrationError(message)


def write(path, data, mode=0o600):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(name, mode)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def config(path):
    values = {}
    for line in path.read_text().splitlines():
        if line.startswith(PREFIX) and "=" in line:
            key, value = line[len(PREFIX) :].split("=", 1)
            values[key] = value.strip().strip('"').strip("'")
    return values


def replace_config(original, values):
    lines = [
        line
        for line in original.splitlines()
        if not line.startswith(PREFIX + "MIGRATION_")
        and line.partition("=")[0] not in {PREFIX + k for k in values}
    ]
    for key, value in values.items():
        if value is not None:
            lines.append(PREFIX + key + "=" + (f'"{value}"' if " " in value else value))
    return ("\n".join(lines) + "\n").encode()


def endpoint(env):
    domain = env["PUBLIC_DOMAIN"]
    host = env["SSH_HOST"]
    key = env["SSH_HOST_KEY"]
    port = int(env["SSH_PORT"])
    for value in (domain, host):
        require(
            re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}", value),
            "Нужен IPv4 или доменное имя без пути и номера порта.",
        )
    require(
        1 <= port <= 65535 and re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/=]+", key),
        "Проверьте порт SSH и ключ Ed25519 нового VPS.",
    )
    load_ssh_public_key(key.encode())
    return dict(domain=domain, host=host, port=port, key=key)


def encode(ticket):
    return base64.urlsafe_b64encode(json.dumps(ticket, separators=(",", ":")).encode()).decode()


def decode(code):
    require(0 < len(code) <= 4096, "Неверный код переезда.")
    ticket = json.loads(base64.b64decode(code, altchars=b"-_", validate=True))
    require(
        isinstance(ticket, dict) and ticket.get("version") == __version__,
        "Обновите оба сервера до одной версии.",
    )
    require(
        re.fullmatch("[0-9a-f]{48}", ticket["id"]) and 0 < ticket["expires"] - time.time() <= 3700,
        "Приглашение истекло или часы VPS расходятся. Повторите prepare.",
    )
    target = endpoint(
        dict(
            PUBLIC_DOMAIN=ticket["domain"],
            SSH_HOST=ticket["host"],
            SSH_PORT=ticket["port"],
            SSH_HOST_KEY=ticket["key"],
        )
    )
    require(all(ticket[k] == v for k, v in target.items()), "Неверные данные получателя.")
    return ticket


def proof(ticket, phase):
    return hashlib.sha256((phase + ":" + encode(ticket)).encode()).hexdigest()


def health(url, expected=None, tries=1):
    for attempt in range(tries):
        try:
            response = httpx.get(url + "/healthz", timeout=8, trust_env=False)
            response.raise_for_status()
            body = response.json()
            if (
                isinstance(body, dict)
                and body.get("status") == "ok"
                and (expected is None or body.get("migration") == expected)
            ):
                return
        except (httpx.HTTPError, ValueError):
            pass
        if attempt + 1 < tries:
            time.sleep(1)
    raise MigrationError(
        f"Не подтверждена готовность {url}/healthz. Проверьте адрес, TLS и код переезда."
    )


def inspect_server(destination=False):
    env = config(CONF / ENV)
    require(not env.get("MIGRATION_SERVER_URL"), "Сервер уже перенаправляет устройства.")
    require(
        env["DB"] == str(DATA / DB)
        and env["SSH_USER"] == "router-tunnel"
        and env["SUPPORT_KEY"] == str(DATA / "support_key")
        and env["SUPPORT_PUBLIC_KEY"] == str(DATA / "support_key.pub")
        and env["AUTHORIZED_KEYS"] == str(DATA / "authorized_keys"),
        "Мастер рассчитан на стандартные пути установки и пользователя router-tunnel.",
    )
    require(
        (DATA / DB).is_file()
        and all((DATA / x).is_file() for x in ("support_key", "support_key.pub")),
        "Проверьте базу и ключи установленного сервера.",
    )
    with closing(sqlite3.connect(DATA / DB)) as db:
        count = db.execute("SELECT COUNT(*) FROM routers").fetchone()[0]
        if destination:
            for table in (
                "routers",
                "clients",
                "accounts",
                "pending_connections",
                "support_sessions",
                "releases_queue",
            ):
                require(
                    not db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone(),
                    "Новый VPS должен быть пустым. Уже есть записи в " + table,
                )
        else:
            require(
                not db.execute("SELECT 1 FROM routers WHERE agent_protocol<2 LIMIT 1").fetchone(),
                "Есть агенты без поддержки переезда. Обновите их до начала переноса.",
            )
            require(
                not db.execute(
                    "SELECT 1 FROM support_sessions WHERE status='active' LIMIT 1"
                ).fetchone(),
                "Завершите все сессии поддержки.",
            )
            require(
                not db.execute(
                    "SELECT 1 FROM releases_queue WHERE status IN ('queued','installing','verifying') LIMIT 1"
                ).fetchone(),
                "Дождитесь окончания обновлений или отмените задания в очереди.",
            )
    return env, count


def prepare():
    env, _ = inspect_server(True)
    health(LOCAL)
    ticket = dict(
        version=__version__,
        id=secrets.token_hex(24),
        expires=int(time.time()) + 3600,
        **endpoint(env),
    )
    host_key = " ".join(Path("/etc/ssh/ssh_host_ed25519_key.pub").read_text().split()[:2])
    require(ticket["key"] == host_key, "Ключ SSH в настройках отличается от ключа VPS.")
    write(CONF / OFFER, encode(ticket).encode())
    write(CONF / MARKER, proof(ticket, "ready").encode(), 0o644)
    print("Новый сервер https://" + ticket["domain"])
    print(
        "На старом VPS выполните sudo routersupport-server migrate send и вставьте код. Срок действия один час."
    )
    print(encode(ticket))


def check_offer(ticket):
    offer = CONF / OFFER
    require(
        offer.is_file() and secrets.compare_digest(offer.read_text(), encode(ticket)),
        "Приглашение отменено или уже использовано.",
    )
    env, _ = inspect_server(True)
    require(
        all(ticket[k] == v for k, v in endpoint(env).items()), "Настройки назначения изменились."
    )
    return env


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def backup():
    run("bash", str(ROOT / "deploy/scheduled-backup.sh"), stdout=sys.stderr)


@contextmanager
def paused():
    try:
        run("systemctl", "stop", SERVICE)
        yield
    finally:
        run("systemctl", "start", SERVICE)
        health(LOCAL, tries=20)


def unpack(archive, stage):
    allowed = {"backend.env", "manifest", "SHA256SUMS"} | {
        "data/" + x for x in PAYLOAD | {"authorized_keys"}
    }
    remaining = shutil.disk_usage(stage).free // 2
    seen = set()
    with tarfile.open(archive, mode="r:gz") as tar:
        for member in tar:
            name = member.name
            if member.isdir() and name in (
                "router-support-migration",
                "router-support-migration/data",
            ):
                continue
            prefix = "router-support-migration/"
            relative = name.removeprefix(prefix)
            require(
                name.startswith(prefix)
                and relative in allowed
                and member.isfile()
                and relative not in seen,
                "Недопустимый файл в архиве.",
            )
            seen.add(relative)
            remaining -= member.size
            require(remaining > 0, "Недостаточно места для распаковки и восстановления.")
            with tar.extractfile(member) as src, (stage / Path(relative).name).open("xb") as dst:
                shutil.copyfileobj(src, dst)
    require(
        {"manifest", ENV, "data/" + DB, "data/support_key", "data/support_key.pub"} <= seen
        and "format=1" in (stage / "manifest").read_text().splitlines(),
        "Неполный архив или неподдерживаемый формат.",
    )


def stage_import(stage, env, count):
    old = config(stage / ENV)
    values = {k: old[k] for k in PRIVATE}
    values.update({k: old.get(k) or None for k in POLICY})
    for val in values.values():
        require(
            val is None or re.fullmatch(r"[A-Za-z0-9._~+/=-]+", val),
            "Некорректный формат переносимых настроек.",
        )
    for key in PRIVATE:
        require(values[key], "В архиве отсутствуют обязательные настройки.")
    require(
        old.get("PANEL_ALLOWED_NETWORK", "0.0.0.0/0") in ("0.0.0.0/0", "0.0.0.0")
        or env.get("PANEL_ALLOWED_NETWORK", "0.0.0.0/0") not in ("0.0.0.0/0", "0.0.0.0"),
        "Настройте ограничение доступа к панели на новом VPS до переноса.",
    )
    with closing(sqlite3.connect(stage / DB)) as db:
        db.row_factory = sqlite3.Row
        require(
            db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite не прошла проверку."
        )
        routers = db.execute("SELECT id,uuid,public_key,ssh_port FROM routers").fetchall()
        require(len(routers) == count, "Количество устройств не совпало.")
        require(
            all(int(env["PORT_START"]) <= r["ssh_port"] <= int(env["PORT_END"]) for r in routers),
            "Расширьте диапазон обратных портов на новом сервере.",
        )
        db.execute("PRAGMA journal_mode=DELETE")
        db.execute("DELETE FROM logins")
        db.execute("DELETE FROM migration_devices")
        db.execute("INSERT INTO migration_devices(router_id) SELECT id FROM routers")
        db.execute("UPDATE routers SET tunnel_diag=NULL")
        db.commit()
    sync_authorized_keys(stage / "authorized_keys", routers)
    write(stage / ENV, replace_config((CONF / ENV).read_text(), values))


def install(stage, ticket, confirm, expected_env):
    # Only an empty destination is eligible. Keep its stopped state for rollback.
    rollback = stage / "rollback"
    rollback.mkdir()
    files = PAYLOAD | {"authorized_keys", DB + "-shm", DB + "-wal", DB + "-journal"}

    def restore_files(source):
        for name in files:
            (DATA / name).unlink(missing_ok=True)
            if (source / name).is_file():
                shutil.copyfile(source / name, DATA / name)
                os.chmod(DATA / name, 0o644 if name == "support_key.pub" else 0o600)
                shutil.chown(DATA / name, user="router-tunnel", group="router-tunnel")

    changed = False
    try:
        run("systemctl", "stop", SERVICE)
        require(
            check_offer(ticket) == expected_env,
            "Настройки нового VPS изменились во время передачи.",
        )
        shutil.copy2(CONF / ENV, rollback / ENV)
        shutil.copytree(DATA, rollback / "data")
        write(CONF / PAUSE, b"receiving")
        changed = True
        restore_files(stage)
        write(CONF / ENV, (stage / ENV).read_bytes())
        run("systemctl", "start", SERVICE)
        health(LOCAL, tries=20)
        write(CONF / MARKER, proof(ticket, "installed").encode(), 0o644)
        confirm()
        write(CONF / MARKER, proof(ticket, "committed").encode(), 0o644)
        (CONF / PAUSE).unlink()
    except BaseException:
        if changed:
            run("systemctl", "stop", SERVICE)
            write(CONF / ENV, (rollback / ENV).read_bytes())
            restore_files(rollback / "data")
            write(CONF / MARKER, proof(ticket, "ready").encode(), 0o644)
            (CONF / PAUSE).unlink(missing_ok=True)
        run("systemctl", "start", SERVICE)
        health(LOCAL, tries=20)
        raise
    (CONF / OFFER).unlink()
    write(
        CONF / "migration-imported-at",
        time.strftime("%Y-%m-%dT%H:%M:%SZ\n", time.gmtime()).encode(),
    )


def receive(stream, output):
    # The invitation alone grants no access. This process runs only after
    # administrative SSH authentication on the receiving machine.
    ticket = decode(stream.readline(8192).decode().strip())
    env = check_offer(ticket)
    backup()
    output.write(b"READY\n")
    output.flush()
    header = json.loads(stream.readline(8192))
    size = header["size"]
    count = header["count"]
    require(
        isinstance(size, int) and 0 < size < shutil.disk_usage(ROOT).free // 2,
        "Недостаточно места на новом VPS.",
    )
    require(isinstance(count, int) and count >= 0, "Некорректное число устройств.")
    with tempfile.TemporaryDirectory(dir=ROOT) as folder:
        stage = Path(folder)
        archive = stage / "incoming.tar.gz"
        digest = hashlib.sha256()
        with archive.open("xb") as target:
            while size:
                part = stream.read(min(1024 * 1024, size))
                require(part, "Передача прервалась.")
                target.write(part)
                digest.update(part)
                size -= len(part)
        require(
            secrets.compare_digest(digest.hexdigest(), header["sha256"]),
            "Контрольная сумма не совпала.",
        )
        unpack(archive, stage)
        stage_import(stage, env, count)

        def confirm():
            output.write(f"IMPORTED {count}\n".encode())
            output.flush()
            require(
                stream.readline(64) == b"COMMIT\n",
                "Подтверждение не получено. Возврат прежней установки.",
            )

        install(stage, ticket, confirm, env)
    output.write(b"COMMITTED\n")
    output.flush()


def ssh_command(ticket, user, known):
    require(re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user), "Неверное имя администратора SSH.")
    host = ticket["host"]
    port = ticket["port"]
    entry = host if port == 22 else f"[{host}]:{port}"
    write(known, f"{entry} {ticket['key']}\n".encode())
    return [
        "ssh",
        "-T",
        "-F",
        "/dev/null",
        "-p",
        str(port),
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        f"UserKnownHostsFile={known}",
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "ConnectTimeout=12",
        "-o",
        "ServerAliveInterval=20",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ForwardAgent=no",
        f"{user}@{host}",
        *([] if user == "root" else ["sudo", "-n"]),
        "/usr/local/bin/routersupport-server",
        "migrate",
        "receive",
    ]


@contextmanager
def receiver(command, ticket):
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            proc.stdin.write(encode(ticket).encode() + b"\n")
            proc.stdin.flush()
            require(
                proc.stdout.readline(128) == b"READY\n",
                "Новый VPS не готов. Проверьте SSH, права администратора и код.",
            )
            yield proc
        finally:
            # EOF before COMMIT asks the receiver to roll back.
            try:
                proc.stdin.close()
            except BrokenPipeError:
                pass
            try:
                proc.wait(timeout=45)
            except subprocess.TimeoutExpired:
                proc.kill()


def transfer(proc, archive, ticket, count):
    with archive.open("rb") as src:
        sha = hashlib.file_digest(src, "sha256").hexdigest()
        src.seek(0)
        header = {"size": archive.stat().st_size, "count": count, "sha256": sha}
        proc.stdin.write(json.dumps(header).encode() + b"\n")
        shutil.copyfileobj(src, proc.stdin, 1024 * 1024)
        proc.stdin.flush()
    require(
        proc.stdout.readline(128) == f"IMPORTED {count}\n".encode(),
        "Импорт не подтверждён. Проверьте состояние на обоих VPS.",
    )
    health("https://" + ticket["domain"], proof(ticket, "installed"), tries=3)
    # Persist the decision before COMMIT so a lost acknowledgement cannot create two writers.
    write(CONF / PAUSE, encode(ticket).encode())
    proc.stdin.write(b"COMMIT\n")
    proc.stdin.flush()
    if proc.stdout.readline(128) != b"COMMITTED\n":
        health("https://" + ticket["domain"], proof(ticket, "committed"), tries=3)


def enable_relay(ticket):
    new = replace_config(
        (CONF / ENV).read_text(),
        {
            "MIGRATION_SERVER_URL": "https://" + ticket["domain"],
            "MIGRATION_SSH_HOST": ticket["host"],
            "MIGRATION_SSH_PORT": str(ticket["port"]),
            "MIGRATION_SSH_HOST_KEY": ticket["key"],
            "MIGRATION_RELAY": "1",
        },
    )
    write(CONF / ENV, new)
    (CONF / PAUSE).unlink()


def resolve():
    pending = CONF / PAUSE
    require(
        pending.exists() and pending.read_text() != "receiving",
        "Нет незавершённого переключения на исходном VPS.",
    )
    # Root-owned local record. A transfer may be resolved after invitation expiry.
    ticket = json.loads(base64.urlsafe_b64decode(pending.read_bytes()))
    url = "https://" + ticket["domain"]
    with paused():
        try:
            health(url, proof(ticket, "committed"), tries=3)
        except MigrationError:
            health(url, proof(ticket, "ready"), tries=3)
            pending.unlink()
            print("Получатель вернулся в исходное состояние. Перенос отменён.")
        else:
            enable_relay(ticket)
            print("Переключение подтверждено.", url)


def send():
    env, count = inspect_server()
    require(
        not (CONF / OFFER).exists(), "Сначала отмените локальную подготовку через migrate cancel."
    )
    ticket = decode(input("Код с нового VPS: ").strip())
    url = "https://" + ticket["domain"]
    require(
        ticket["domain"].lower() != env["PUBLIC_DOMAIN"].lower(),
        "Нужен отдельный адрес нового VPS.",
    )
    require(
        ticket["key"] != env["SSH_HOST_KEY"],
        "Ключи серверов совпадают. Проверьте, что это разные VPS.",
    )
    user = input("Администратор SSH на новом VPS [root]: ").strip() or "root"
    health(url, proof(ticket, "ready"))
    with tempfile.TemporaryDirectory(dir=ROOT) as folder:
        work = Path(folder)
        command = ssh_command(ticket, user, work / "known_hosts")
        print(f"Перенос {count} устройств с {env['PUBLIC_DOMAIN']} на {url}")
        print(f"Получатель SSH {user}@{ticket['host']} порт {ticket['port']}")
        print("Будут переданы база, учётные записи, настройки доступа и ключи поддержки.")
        print(
            "Во время передачи API приостановится. После переноса старый VPS будет только направлять роутеры."
        )
        if (
            input("Для подтверждения введите адрес нового VPS без https://: ").strip()
            != ticket["domain"]
        ):
            print("Отменено. Изменений нет.")
            return
        backup()
        with receiver(command, ticket) as proc, paused():
            _, count = inspect_server()
            archive = Path(
                run(
                    "bash",
                    str(ROOT / "deploy/export-migration.sh"),
                    str(work),
                    stdout=subprocess.PIPE,
                    text=True,
                ).stdout.strip()
            )
            print("Передача и проверка снимка…", flush=True)
            transfer(proc, archive, ticket, count)
            enable_relay(ticket)
    write(
        CONF / "migration-started-at", time.strftime("%Y-%m-%dT%H:%M:%SZ\n", time.gmtime()).encode()
    )
    print(f"Передано устройств: {count}. Новый адрес {url}. Оставьте старый HTTPS доступным.")
    print("На новом VPS проверьте sudo routersupport-server migrate status")


def status():
    if (CONF / PAUSE).exists():
        print(
            "Перенос приостановлен. Проверьте получателя и выполните migrate resolve на исходном VPS."
        )
        return
    env = config(CONF / ENV)
    if env.get("MIGRATION_SERVER_URL"):
        print("Старый VPS направляет устройства на", env["MIGRATION_SERVER_URL"])
        return
    if (CONF / OFFER).exists():
        decode((CONF / OFFER).read_text())
        print("Ожидается передача. Для выпуска нового кода повторите migrate prepare.")
        return
    with closing(sqlite3.connect(DATA / DB)) as db:
        rows = db.execute("""SELECT r.name,r.uuid,d.received_at FROM migration_devices d
                              JOIN routers r ON r.id=d.router_id ORDER BY r.name""").fetchall()
    if not rows:
        print("Нет импортированных устройств.")
        return
    print(f"Первый ответ после переноса: {sum(bool(r[2]) for r in rows)}/{len(rows)}")
    for name, uuid, received in rows:
        if not received:
            print("Ожидается", repr(name), uuid)
    print("Текущее состояние SSH смотрите в панели в разделе «Переезд».")


def cancel():
    require(
        (CONF / OFFER).exists(),
        "Нет ожидающего приглашения. Перенос после переключения не отменяется этой командой.",
    )
    (CONF / OFFER).unlink()
    (CONF / MARKER).unlink(missing_ok=True)
    print("Приглашение отменено.")


def main(argv):
    parser = argparse.ArgumentParser(
        prog="routersupport-server migrate",
        description="Переезд между VPS. На новом — prepare, на старом — send, затем status на новом.",
    )
    parser.add_argument(
        "action",
        choices=["prepare", "send", "status", "cancel", "resolve", "receive"],
        nargs="?",
        default="status",
    )
    args = parser.parse_args(argv)
    if os.geteuid():
        print("Запустите через sudo.", file=sys.stderr)
        return 1
    try:
        os.umask(0o077)

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGALRM):
            signal.signal(signum, interrupt)
        signal.alarm(3600)
        with open("/run/routersupport-server-update.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(
                not (CONF / PAUSE).exists() or args.action in ("status", "resolve"),
                "Есть незавершённый перенос. Проверьте migrate status.",
            )
            if args.action == "receive":
                receive(sys.stdin.buffer, sys.stdout.buffer)
            else:
                {
                    "resolve": resolve,
                    "prepare": prepare,
                    "send": send,
                    "status": status,
                    "cancel": cancel,
                }[args.action]()
    except BlockingIOError:
        print("Сервер уже обновляется или переносится.", file=sys.stderr)
        return 1
    except MigrationError as error:
        print(error, file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("Перенос прерван. Проверьте migrate status на обоих VPS.", file=sys.stderr)
        return 1
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        sqlite3.Error,
        tarfile.TarError,
        subprocess.SubprocessError,
    ) as error:
        print(
            "Ошибка переезда:",
            type(error).__name__,
            "Проверьте установку, SSH и состояние обоих VPS.",
            file=sys.stderr,
        )
        return 1
    return 0
