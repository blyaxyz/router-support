"""Fixed OpenWrt actions. Delayed writes are bound to their original support session."""

import asyncio
import csv
import io
import ipaddress
import logging
import re
import shutil
import socket
import subprocess
import time
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, ValidationError

from backend.api.fleet import Customer
from backend.auth import require_engineer
from backend.services.maintenance import remote, snapshot
from backend.vault import vault

router = APIRouter(prefix="/api", dependencies=[Depends(require_engineer)])
started = time.time()


def device(db, uuid):
    row = db.execute(
        "SELECT id,ssh_port,agent_version FROM routers WHERE uuid=?", (uuid,)
    ).fetchone()
    if not row:
        raise HTTPException(404, "Устройство удалено")
    return row


def banner(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2) as conn:
            deadline = time.monotonic() + 2
            data = b""
            while len(data) < 8:
                conn.settimeout(max(0.01, deadline - time.monotonic()))
                chunk = conn.recv(8 - len(data))
                if not chunk:
                    return False
                data += chunk
            return data.startswith((b"SSH-2.0-", b"SSH-1.99"))
    except OSError:
        return False


def busy(db, rid):
    return db.execute(
        """SELECT 1 FROM support_sessions WHERE router_id=? AND status='active'
    UNION ALL SELECT 1 FROM releases_queue WHERE router_id=? AND status IN ('installing','verifying')""",
        (rid, rid),
    ).fetchone()


def heartbeat_check(database, row, listening):
    rid = row["id"]
    now = int(time.time())
    with database.connect() as db:
        db.execute("INSERT OR IGNORE INTO ssh_checks(router_id) VALUES(?)", (rid,))
        check = db.execute("SELECT * FROM ssh_checks WHERE router_id=?", (rid,)).fetchone()
        if (
            listening
            and check["ok"]
            and now - check["stamp"] < 120
            and not db.execute(
                "SELECT 1 FROM tasks WHERE router_id=? AND kind='repair' AND status='queued'",
                (rid,),
            ).fetchone()
        ):
            return False
        if now - check["stamp"] < 25:
            return False
    ok = listening and banner(row["ssh_port"])
    with database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute(
            "UPDATE ssh_checks SET stamp=?,ok=?,misses=? WHERE router_id=? AND stamp=?",
            (now, ok, check["misses"] + 1 if listening and not ok else 0, rid, check["stamp"]),
        ).rowcount:
            return False
        if listening and not ok and check["misses"] == 0:
            db.execute(
                "INSERT INTO router_changes(router_id,stamp,detail) VALUES(?,?,?)",
                (rid, now, "Обратный порт открыт, SSH не ответил"),
            )
        if ok and check["ok"] == 0:
            db.execute(
                "INSERT INTO router_changes(router_id,stamp,detail) VALUES(?,?,?)",
                (rid, now, "SSH снова отвечает"),
            )
        if busy(db, rid) or now - check["last_retry"] < 300:
            return False
        manual = db.execute(
            "SELECT * FROM tasks WHERE router_id=? AND kind='repair' AND status='queued' AND due>=?",
            (rid, now - 180),
        ).fetchone()
        if manual:
            if not allowed(db, manual, now, False):
                return False
            db.execute(
                "UPDATE tasks SET status='sent',changed=?,detail='Запрос передан агенту' WHERE id=?",
                (now, manual["id"]),
            )
        elif listening and not ok and check["misses"] >= 2:
            db.execute(
                "INSERT INTO router_changes(router_id,stamp,detail) VALUES(?,?,?)",
                (rid, now, "Порт открыт, три проверки без ответа SSH · запрошено восстановление"),
            )
        else:
            return False
        db.execute("UPDATE ssh_checks SET last_retry=?,misses=0 WHERE router_id=?", (now, rid))
        return True


@router.post("/routers/{router_uuid}/ssh-check")
def check_ssh(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        r = device(db, router_uuid)
    port = request.app.state.session_manager.tunnel_is_listening(r["ssh_port"])
    return {"port": port, "ssh": port and banner(r["ssh_port"])}


@router.post("/routers/{router_uuid}/repair")
def repair_ssh(router_uuid: str, request: Request):
    now = int(time.time())
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = device(db, router_uuid)
        rid = row["id"]
        if not db.execute(
            "SELECT 1 FROM ssh_checks WHERE router_id=? AND stamp>?", (rid, now - 240)
        ).fetchone():
            raise HTTPException(409, "Нужен ответ агента 2026.12.27.3 или новее")
        if (
            busy(db, rid)
            or db.execute(
                "SELECT 1 FROM tasks WHERE kind='repair' AND router_id=? AND status='queued' UNION ALL SELECT 1 FROM ssh_checks WHERE router_id=? AND last_retry>?",
                (rid, rid, now - 300),
            ).fetchone()
        ):
            raise HTTPException(
                409, "Идёт поддержка, обновление или восстановление. Интервал повторов 5 минут"
            )
        db.execute(
            "INSERT INTO tasks(router_id,actor,kind,value,due,changed,status) VALUES(?,?,'repair','',?,?,'queued')",
            (rid, request.state.actor["name"], now, now),
        )
    return {"ok": True}


class Action(BaseModel):
    kind: Literal["dns", "channel", "reboot"]
    value: str = Field(default="", max_length=120)
    delay: int = Field(default=0, ge=0, le=1440)
    confirm: bool = False


def script(kind, value):
    if kind == "reboot" and not value:
        return (
            "command -v reboot >/dev/null || exit 1; (sleep 3; reboot) </dev/null >/dev/null 2>&1 &"
        )
    if kind == "dns":
        try:
            ips = [str(ipaddress.IPv4Address(x)) for x in value.split()]
        except ValueError:
            ips = []
        if value != "auto" and not 1 <= len(ips) <= 2:
            raise HTTPException(422, "Укажите один или два IPv4 через пробел либо auto")
        commands = (
            "uci set network.wan.peerdns=1"
            if not ips
            else "uci set network.wan.peerdns=0\n"
            + "\n".join("uci add_list network.wan.dns=" + ip for ip in ips)
        )
        return (
            """set -e
command -v ifup >/dev/null
command -v ubus >/dev/null
test "$(uci -q get network.wan)" = interface
test -z "$(uci changes network)"
trap 'uci revert network' EXIT
uci -q delete network.wan.dns || :
"""
            + commands
            + """
uci commit network
trap - EXIT
(sleep 2; ubus call network reload && ifup wan) </dev/null >/dev/null 2>&1 &
"""
        )
    if kind == "channel" and re.fullmatch(r"radio[0-9]{1,2} (auto|[1-9][0-9]{0,2})", value):
        radio, ch = value.split()
        if ch not in ("auto", "36", "40", "44", "48") and not 1 <= int(ch) <= 13:
            raise HTTPException(422, "Канал не поддерживается")
        return f"""set -e
command -v wifi >/dev/null
test "$(uci -q get wireless.{radio})" = wifi-device
test -z "$(uci changes wireless)"
band="$(uci -q get wireless.{radio}.band || :)"
case "$band:{ch}" in
*:auto|2g:[1-9]|2g:1[0-3]|5g:36|5g:40|5g:44|5g:48) ;;
*) exit 1 ;;
esac
trap 'uci revert wireless' EXIT
uci set wireless.{radio}.channel={ch}
uci commit wireless
trap - EXIT
(sleep 2; wifi reload) </dev/null >/dev/null 2>&1 &
"""
    raise HTTPException(422, "Недопустимый параметр")


def allowed(db, t, when, session=True):
    rid = t["router_id"]
    if (
        t["actor"] != "bootstrap"
        and not db.execute(
            "SELECT 1 FROM accounts WHERE name=? AND role IN ('admin','engineer') AND (expires=0 OR expires>?) AND (scope IS NULL OR scope=(SELECT uuid FROM routers WHERE id=?))",
            (t["actor"], when, rid),
        ).fetchone()
    ):
        return False
    if db.execute(
        "SELECT 1 FROM equipment WHERE router_id=? AND consent=1 AND approved<=?", (rid, when)
    ).fetchone():
        return False
    if not session:
        return True
    return bool(
        db.execute(
            """SELECT 1 FROM support_sessions s JOIN support_owners o ON o.session_id=s.id WHERE s.id=? AND s.router_id=? AND o.actor=? AND status='active' AND unixepoch(expires_at)>?""",
            (t["sid"], rid, t["actor"], when),
        ).fetchone()
    )


@router.post("/routers/{router_uuid}/actions")
def queue_action(router_uuid: str, data: Action, request: Request):
    if not data.confirm:
        raise HTTPException(422, "Подтвердите операцию")
    script(data.kind, data.value)
    sid, _ = request.app.state.session_manager.access_spec(router_uuid)
    now = int(time.time())
    due = now + data.delay * 60
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        t = dict(
            router_id=device(db, router_uuid)["id"], actor=request.state.actor["name"], sid=sid
        )
        if not allowed(db, t, due + 10):
            raise HTTPException(409, "Недостаточно времени сессии или согласия")
        if db.execute(
            "SELECT 1 FROM tasks WHERE router_id=? AND status IN ('queued','running') AND abs(due-?)<60",
            (t["router_id"], due),
        ).fetchone():
            raise HTTPException(409, "Разнесите операции минимум на минуту")
        ident = db.execute(
            "INSERT INTO tasks(router_id,actor,sid,kind,value,due,changed,status) VALUES(?,?,?,?,?,?,?,'queued')",
            (*t.values(), data.kind, data.value, due, now),
        ).lastrowid
    return {"id": ident}


@router.get("/routers/{router_uuid}/actions")
def action_list(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(r)
            for r in db.execute(
                "SELECT * FROM tasks WHERE router_id=? ORDER BY status='queued' DESC,id DESC LIMIT 100",
                (device(db, router_uuid)["id"],),
            )
        ]


@router.post("/routers/{router_uuid}/actions/{ident}/cancel")
def cancel_action(router_uuid: str, ident: int, request: Request):
    a = request.state.actor
    with request.app.state.database.connect() as db:
        if not db.execute(
            "UPDATE tasks SET status='cancelled',changed=? WHERE id=? AND router_id=? AND status='queued' AND (actor=? OR ?)",
            (
                int(time.time()),
                ident,
                device(db, router_uuid)["id"],
                a["name"],
                a["role"] == "admin",
            ),
        ).rowcount:
            raise HTTPException(409, "Задача недоступна для отмены")
    return {"ok": True}


def process(manager):
    now = int(time.time())
    with manager.database.connect() as db:
        db.execute(
            """UPDATE tasks SET status='cancelled',changed=?,detail='Сессия завершена' WHERE status='queued' AND sid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM support_sessions WHERE id=tasks.sid AND status='active' AND unixepoch(expires_at)>?)""",
            (now, now),
        )
        db.execute(
            "UPDATE tasks SET status='expired',changed=? WHERE status='queued' AND due<?",
            (now, now - 180),
        )
        t = db.execute(
            """SELECT t.*,r.uuid FROM tasks t JOIN routers r ON r.id=t.router_id WHERE status='queued' AND kind!='repair' AND due<=? ORDER BY due LIMIT 1""",
            (now,),
        ).fetchone()
        if not t:
            return
        db.execute("UPDATE tasks SET status='running',changed=? WHERE id=?", (now, t["id"]))
    status = "failed"
    detail = "Не удалось подтвердить выполнение"
    try:

        def check():
            with manager.database.connect() as db:
                if not allowed(db, t, time.time()):
                    raise HTTPException(409, "Доступ или сессия завершены")

        check()
        if t["kind"] != "reboot":
            snapshot(
                manager,
                t["uuid"],
                t["actor"],
                "Перед изменением " + t["kind"],
                expected_sid=t["sid"],
            )
        check()
        remote(manager, t["uuid"], script(t["kind"], t["value"]), expected_sid=t["sid"])
        status = "sent"
        detail = "Команда принята · проверьте связь и результат"
    except HTTPException as e:
        detail = str(e.detail)
    except Exception:
        logging.exception("Router operation failed")
    with manager.database.connect() as db:
        db.execute(
            "UPDATE tasks SET status=?,detail=?,changed=? WHERE id=?",
            (status, detail, int(time.time()), t["id"]),
        )


async def worker(manager):
    with manager.database.connect() as db:
        db.execute(
            "UPDATE tasks SET status='failed',detail='Сервер перезапущен' WHERE status='running'"
        )
    last_hour = None
    while True:
        try:
            hour = int(time.time()) // 3600
            if last_hour != hour:
                with manager.database.connect() as db:
                    db.execute(
                        "INSERT OR REPLACE INTO db_sizes VALUES(?,?)",
                        (hour, manager.database.path.stat().st_size),
                    )
                    db.execute("DELETE FROM db_sizes WHERE hour<?", (hour - 744,))
                    db.execute("DELETE FROM lan_clients WHERE last_seen<unixepoch()-2592000")
                last_hour = hour
            await asyncio.to_thread(process, manager)
        except Exception:
            logging.exception("Task queue unavailable")
        await asyncio.sleep(3)


@router.get("/routers/{router_uuid}/timeline")
def timeline(
    router_uuid: str,
    request: Request,
    days: int = Query(7, ge=1, le=90),
    kind: str = "",
    actor: str = "",
    ticket: int = 0,
    page: int = Query(1, ge=1),
):
    a = request.state.actor
    with request.app.state.database.connect() as db:
        db.create_function("fold", 1, lambda x: (x or "").casefold())
        rid = device(db, router_uuid)["id"]
        queries = [
            "SELECT unixepoch(observed_at) stamp,'Связь' kind,'' actor,status detail,0 sid,0 ticket FROM availability WHERE router_id=:rid",
            "SELECT stamp,'Система','',detail,0,0 FROM router_changes WHERE router_id=:rid",
            "SELECT stamp,'Диагностика',actor,'Проверка',0,0 FROM reports WHERE router_id=:rid",
            "SELECT stamp,'Копия',actor,reason,0,0 FROM snapshots WHERE router_id=:rid",
            "SELECT changed,'Обновление',actor,version||' · '||status,0,0 FROM releases_queue WHERE router_id=:rid",
            "SELECT changed,'Действие',actor,kind||' '||value||' · '||status||' '||detail,sid,0 FROM tasks WHERE router_id=:rid",
            "SELECT unixepoch(started_at),'Сессия',o.actor,'Начало #'||s.id,s.id,0 FROM support_sessions s LEFT JOIN support_owners o ON o.session_id=s.id WHERE router_id=:rid",
            "SELECT unixepoch(ended_at),'Сессия',o.actor,'Конец #'||s.id||' '||coalesce(end_reason,''),s.id,0 FROM support_sessions s LEFT JOIN support_owners o ON o.session_id=s.id WHERE router_id=:rid AND ended_at IS NOT NULL",
        ]
        if a["role"] == "admin":
            queries.append(
                "SELECT unixepoch(created_at),'Журнал','',category||' · '||message,0,0 FROM event_logs WHERE router_uuid=:uuid"
            )
        if not a["scope"] and a["role"] != "observer":
            queries.append(
                "SELECT coalesce(updated,stamp),'Заявка',actor,'#'||id||' · '||state||' · '||note,session_id,id FROM cases WHERE router_uuid=:uuid"
            )
            queries.append(
                """SELECT stamp,'Заявка',actor,'#'||case_id||' · '||state,sid,case_id FROM case_activity h WHERE router_id=:rid AND id!=(SELECT max(id) FROM case_activity WHERE case_id=h.case_id)"""
            )
        elif ticket:
            raise HTTPException(403, "Нет доступа")
        sql = (
            "SELECT * FROM ("
            + " UNION ALL ".join(queries)
            + """) WHERE stamp>=:since AND (:kind='' OR kind=:kind) AND (:actor='' OR instr(fold(actor),fold(:actor)))
        AND (:ticket=0 OR ticket=:ticket OR (sid>0 AND sid=(SELECT session_id FROM cases WHERE id=:ticket AND router_uuid=:uuid)))
        ORDER BY stamp DESC, kind, detail LIMIT 51 OFFSET :skip"""
        )
        return [
            dict(x)
            for x in db.execute(
                sql,
                dict(
                    rid=rid,
                    uuid=router_uuid,
                    since=int(time.time()) - days * 86400,
                    kind=kind,
                    actor=actor,
                    ticket=ticket,
                    skip=(page - 1) * 50,
                ),
            )
        ]


NETWORK = r"""
date +%s
echo RADIO
uci show wireless 2>/dev/null | grep -E '^wireless\.radio[0-9]+\.(band|channel|disabled)='
echo DNS
uci -q get network.wan.dns
echo LEASE
head -n 512 /tmp/dhcp.leases 2>/dev/null
echo NEIGH
ip neigh show dev br-lan | head -n 512
for dev in $(iw dev 2>/dev/null | awk '$1=="Interface" {print $2}'); do
    echo "WIFI $dev"
    iw dev "$dev" info | grep -E 'channel |type '
    iw dev "$dev" survey dump | awk '/frequency:/ {use=($0~/in use/)} use && /noise:|active time:|busy time:/'
    iw dev "$dev" station dump | grep -E 'Station |signal:|bitrate:|connected time:|tx failed:|tx retries:' | head -n 2048
done
echo END
"""
MAC = r"(?:[a-f0-9]{2}:){5}[a-f0-9]{2}"


def network(raw):
    stations = {}
    radios = {}
    wifi = []
    clock = 0
    mode = ""
    dns = ""
    station = None
    for line in raw.decode(errors="replace").splitlines():
        line = line.strip()
        if line in ("RADIO", "DNS", "LEASE", "NEIGH", "END"):
            mode = line
            continue
        if line.startswith("WIFI "):
            mode = "WIFI"
            radio = {"name": line[5:], "clients": 0}
            wifi.append(radio)
            station = None
            continue
        parts = line.split()
        if not parts:
            continue
        if not mode and line.isdigit():
            clock = int(line)
        if mode == "DNS":
            dns = line
        if mode == "RADIO":
            m = re.fullmatch(r"wireless\.(radio\d+)\.(band|channel|disabled)='?([a-z0-9]+)'?", line)
            if m:
                radios.setdefault(m[1], {})[m[2]] = m[3]
        if mode == "LEASE" and len(parts) >= 4 and re.fullmatch(MAC, parts[1].lower()):
            if not parts[0].isdigit() or 0 < int(parts[0]) < clock:
                continue
            stations[parts[1].lower()] = {
                "name": parts[3],
                "ip": parts[2],
                "link": "DHCP",
                "expires": parts[0],
            }
        if (
            mode == "NEIGH"
            and "lladdr" in parts
            and parts[-1] in ("REACHABLE", "DELAY", "STALE", "PROBE")
        ):
            match = re.search(MAC, line.lower())
            if match:
                client = stations.setdefault(match[0], {})
                client.setdefault("ip", parts[0])
                client["link"] = "br-lan · " + parts[-1]
        if mode != "WIFI":
            continue
        if line.startswith("Station "):
            station = None
            if len(parts) > 1 and re.fullmatch(MAC, parts[1].lower()):
                station = stations.setdefault(parts[1].lower(), {})
                station["link"] = radio["name"]
                radio["clients"] += 1
        elif line.startswith("channel ") and ":" not in line.split("(", 1)[0]:
            radio["channel"] = line
        elif ":" in line:
            key, val = line.split(":", 1)
            if station is not None and key in (
                "signal",
                "tx bitrate",
                "rx bitrate",
                "connected time",
                "tx failed",
                "tx retries",
            ):
                station[key] = val.strip()
            elif key in ("noise", "channel active time", "channel busy time"):
                number = re.match(r"-?\d+", val.strip())
                if number:
                    radio[key] = int(number[0])
    for radio in wifi:
        if radio.get("channel active time") and "channel busy time" in radio:
            radio["load"] = round(100 * radio["channel busy time"] / radio["channel active time"])
    return dict(stations=stations, radios=radios, wifi=wifi, dns=dns)


@router.post("/routers/{router_uuid}/network")
def network_state(router_uuid: str, request: Request, remember: bool = False):
    data = network(remote(request.app.state.session_manager, router_uuid, NETWORK))
    now = int(time.time())
    with request.app.state.database.connect() as db:
        rid = device(db, router_uuid)["id"]
        if remember:
            db.executemany(
                """INSERT INTO lan_clients(router_id,mac,first_seen,last_seen) VALUES(?,?,?,?)
            ON CONFLICT(router_id,mac) DO UPDATE SET last_seen=excluded.last_seen""",
                [(rid, m, now, now) for m in data["stations"]],
            )
        for r in db.execute("SELECT * FROM lan_clients WHERE router_id=?", (rid,)):
            data["stations"].setdefault(r["mac"], {"link": "История"}).update(dict(r))
    return data


class Alias(BaseModel):
    mac: str = Field(pattern="^" + MAC + "$")
    name: str = Field(max_length=80)


@router.post("/routers/{router_uuid}/alias")
def rename_station(router_uuid: str, request: Request, data: Alias):
    with request.app.state.database.connect() as db:
        if not db.execute(
            "UPDATE lan_clients SET alias=? WHERE router_id=? AND mac=?",
            (data.name, device(db, router_uuid)["id"], data.mac),
        ).rowcount:
            raise HTTPException(404, "Сначала сохраните историю")
    return {"ok": True}


@router.post("/routers/{router_uuid}/forget")
def purge_stations(router_uuid: str, request: Request):
    with request.app.state.database.connect() as db:
        db.execute("DELETE FROM lan_clients WHERE router_id=?", (device(db, router_uuid)["id"],))
    return {"ok": True}


def cpu():
    values = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    return sum(values), values[3] + values[4]


@router.get("/infrastructure")
def infrastructure(request: Request):
    st = request.app.state
    disk = shutil.disk_usage(st.database.path.parent)
    info = {
        "disk": round(disk.used * 100 / disk.total),
        "free": disk.free,
        "db": st.database.path.stat().st_size,
        "uptime": int(time.time() - started),
    }
    try:
        mem = dict(re.findall(r"(\w+):\s+(\d+)", Path("/proc/meminfo").read_text()))
        info["ram"] = round(100 - 100 * int(mem["MemAvailable"]) / int(mem["MemTotal"]))
        total, idle = cpu()
        time.sleep(0.15)
        tt, ii = cpu()
        if tt > total:
            info["cpu"] = round(100 - 100 * (ii - idle) / (tt - total))
    except (OSError, ValueError, KeyError, IndexError):
        pass
    try:
        info["backup"] = int(Path("/var/lib/router-support-backup/verified").read_text())
    except (OSError, ValueError):
        pass
    units = ["router-support", "sshd", "ssh", "apache2", "router-support-backup.timer"]
    try:
        states = subprocess.run(
            ["systemctl", "is-active", *units], capture_output=True, timeout=2, text=True
        ).stdout.splitlines()
        info["services"] = dict(zip(units, states))
    except (OSError, subprocess.TimeoutExpired):
        pass
    with st.database.connect() as db:
        prev = db.execute(
            "SELECT bytes FROM db_sizes WHERE hour <= unixepoch()/3600-24 ORDER BY hour DESC LIMIT 1"
        ).fetchone()
        if prev:
            info["growth"] = info["db"] - prev[0]
        info["tunnels"] = sum(
            st.session_manager.tunnel_is_listening(x[0])
            for x in db.execute("SELECT ssh_port FROM routers")
        )
        info.update(
            dict(
                db.execute("""SELECT (SELECT count(*) FROM routers) devices,
        (SELECT count(*) FROM availability a WHERE status='online' AND id=(SELECT max(id) FROM availability WHERE router_id=a.router_id)) online,
        (SELECT count(*) FROM support_sessions WHERE status='active') sessions,
        (SELECT count(*) FROM releases_queue WHERE status IN ('queued','installing','verifying')) updates,
        (SELECT count(*) FROM tasks WHERE status IN ('queued','running')) pending,
        (SELECT count(*) FROM tasks WHERE status='failed' AND changed>=unixepoch()-86400) failures,
        (SELECT count(*) FROM event_logs WHERE level='ERROR' AND unixepoch(created_at)>=unixepoch()-86400) errors""").fetchone()
            )
        )
    info["ports"] = st.settings.reverse_port_end - st.settings.reverse_port_start + 1
    return info


@router.get("/clients/{cid}/files")
def file_list(cid: int, request: Request):
    with request.app.state.database.connect() as db:
        return [
            dict(x)
            for x in db.execute(
                "SELECT id,name,stamp FROM client_files WHERE client_id=? ORDER BY id DESC", (cid,)
            )
        ]


@router.post("/clients/{cid}/files")
async def file_save(cid: int, request: Request, name: str = Query(min_length=1, max_length=128)):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 5 * 1024 * 1024:
            raise HTTPException(413, "Допустимо до 5 МиБ")
        data.extend(chunk)
    types = {
        ".pdf": b"%PDF-",
        ".png": b"\x89PNG\r\n\x1a\n",
        ".jpg": b"\xff\xd8\xff",
        ".jpeg": b"\xff\xd8\xff",
    }
    ext = Path(name).suffix.lower()
    if ext not in types or not data.startswith(types[ext]):
        raise HTTPException(422, "Допустимы PDF, PNG и JPEG")
    sealed = vault(request.app.state.settings, f"client/{cid}").encrypt(bytes(data))
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM clients WHERE id=?", (cid,)).fetchone():
            raise HTTPException(404, "Клиент удалён")
        if (
            db.execute("SELECT count(*) FROM client_files WHERE client_id=?", (cid,)).fetchone()[0]
            >= 10
        ):
            raise HTTPException(409, "Лимит 10 файлов на клиента")
        db.execute(
            "INSERT INTO client_files(client_id,name,payload,stamp) VALUES(?,?,?,?)",
            (cid, name, sealed, int(time.time())),
        )
    return {"ok": True}


@router.get("/clients/{cid}/files/{ident}")
def file_fetch(cid: int, ident: int, request: Request):
    with request.app.state.database.connect() as db:
        row = db.execute(
            "SELECT name,payload FROM client_files WHERE client_id=? AND id=?", (cid, ident)
        ).fetchone()
    if not row:
        raise HTTPException(404, "Файл удалён")
    return Response(
        vault(request.app.state.settings, f"client/{cid}").decrypt(row["payload"]),
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(row["name"], safe=""),
            "Cache-Control": "no-store",
        },
    )


@router.post("/clients/{cid}/files/{ident}/remove")
def file_remove(cid: int, ident: int, request: Request):
    with request.app.state.database.connect() as db:
        db.execute("DELETE FROM client_files WHERE client_id=? AND id=?", (cid, ident))
    return {"ok": True}


class ImportBatch(BaseModel):
    content: str = Field(max_length=1000000)
    confirm: bool = False


@router.post("/client-import")
def client_import(request: Request, data: ImportBatch):
    fields = list(Customer.model_fields)
    fields.remove("id")
    fields.remove("routers")
    reader = csv.DictReader(
        io.StringIO(data.content.lstrip("\ufeff")),
        delimiter=";" if ";" in data.content.split("\n")[0] else ",",
    )
    if "name" not in (reader.fieldnames or []) or set(reader.fieldnames) - set(fields):
        raise HTTPException(422, "Нужен CSV с заголовками из экспорта и полем name")
    with request.app.state.database.connect() as db:
        db.execute("BEGIN IMMEDIATE")
        known = {x[0].strip().casefold() for x in db.execute("SELECT name FROM clients")}
        added = skipped = 0
        try:
            for i, row in enumerate(reader, 2):
                if i > 501:
                    raise HTTPException(422, "Максимум 500 строк")
                if None in row:
                    raise HTTPException(422, f"Лишние столбцы в строке {i}")
                obj = Customer.model_validate(row)
                key = obj.name.casefold()
                if key in known:
                    skipped += 1
                    continue
                known.add(key)
                added += 1
                if data.confirm:
                    db.execute(
                        "INSERT INTO clients("
                        + ",".join(fields)
                        + ") VALUES("
                        + ",".join("?" for _ in fields)
                        + ")",
                        [getattr(obj, k) for k in fields],
                    )
        except (csv.Error, ValidationError) as exc:
            raise HTTPException(422, f"Ошибка CSV в строке {reader.line_num}") from exc
    return {"added": added, "skipped": skipped}
