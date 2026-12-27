"""Fixed maintenance operations through the same verified SSH transport as the panel."""

import io
import re
import subprocess
import tarfile
import time

from fastapi import HTTPException

from backend.vault import vault

CONFIGS = ("network", "wireless", "dhcp", "firewall", "system")
COLLECT = """cd /etc/config || exit 1
set --
for name in network wireless dhcp firewall system; do
    if [ -f "$name" ] && [ ! -L "$name" ]; then set -- "$@" "$name"; fi
done
[ "$#" -gt 0 ] && tar -cf - "$@" | head -c 2097153"""
DIAGNOSTICS = """
echo '--- WAN ---'
ip route show default
echo '--- Internet ---'
ping -c 3 -W 2 1.1.1.1 2>&1
echo '--- DNS ---'
nslookup openwrt.org 2>&1 | head -n 10
echo '--- System ---'
uptime
free
df -h /overlay /tmp
echo '--- Storage ---'
df -Pk /overlay 2>/dev/null | awk 'NR==2 {print $4}'
echo '--- DHCP ---'
if pidof dnsmasq >/dev/null; then uci -q get dhcp.lan.ignore || echo default; else echo stopped; fi
echo '--- WiFi ---'
if command -v iw >/dev/null; then
    iw dev | awk '$1=="type" && $2=="AP" {n++} END {print n+0}'
    for dev in $(iw dev | awk '$1=="Interface" {print $2}'); do
        iw dev "$dev" survey dump | awk '/frequency:/ {use=($0~/in use/)} use && /channel active time:/ {a=$4} use && /channel busy time:/ && a>0 {print "load",int($4*100/a)}'
    done
fi
echo '--- Clock ---'
date +%s
echo '--- Services ---'
for s in dnsmasq dropbear uhttpd v2raya nfqws2; do
    if pidof "$s" >/dev/null; then echo "$s running"; else echo "$s stopped"; fi
done
echo '--- Boot reason / recent errors ---'
logread 2>/dev/null | grep -Ei 'reboot reason|reset cause|watchdog reset|[.]err |[.]crit |out of memory' | tail -n 20 | cut -c1-240
"""


def remote(manager, uuid, script, *, data=None, session=True, timeout=30, expected_sid=None):
    if session:
        sid, command = manager.access_spec(uuid)
        if expected_sid is not None and sid != expected_sid:
            raise HTTPException(409, "Сессия изменилась")
    else:
        row = manager._router_for_access(uuid)
        command = manager._ssh_base_command(row["ssh_port"])
    try:
        with subprocess.Popen(
            [*command, "-T", "root@127.0.0.1", script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        ) as proc:
            try:
                if session and not manager.register_child(sid, proc):
                    raise HTTPException(409, "Сессия поддержки завершена")
                output, _ = proc.communicate(input=data, timeout=timeout)
            finally:
                manager.terminate_process(proc)
                if session:
                    manager.unregister_child(sid, proc)
            if proc.returncode:
                raise HTTPException(502, "Не удалось выполнить операцию на роутере")
            return output
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HTTPException(502, "Ошибка SSH или истекло время ожидания") from exc


def unpack(raw):
    if not raw or len(raw) > 2 * 1024 * 1024:
        raise HTTPException(422, "Пустая или слишком большая копия")
    result = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
            for entry in archive:
                if (
                    entry.name not in CONFIGS
                    or entry.name in result
                    or not entry.isfile()
                    or entry.size < 0
                    or entry.size > 2**21
                    or entry.sparse is not None
                ):
                    raise HTTPException(422, "Недопустимый состав копии")
                result[entry.name] = archive.extractfile(entry).read()
    except (tarfile.TarError, OSError) as exc:
        raise HTTPException(422, "Повреждённая копия") from exc
    if not result:
        raise HTTPException(422, "Нет конфигурации")
    return result


def snapshot(manager, uuid, actor, reason, *, session=True, expected_sid=None):
    raw = remote(
        manager,
        uuid,
        COLLECT,
        session=session,
        **({"expected_sid": expected_sid} if expected_sid else {}),
    )
    unpack(raw)
    encrypted = vault(manager.settings, "config/" + uuid).encrypt(raw)
    with manager.database.connect() as db:
        cursor = db.execute(
            """INSERT INTO snapshots(router_id,stamp,actor,reason,payload,source_uuid)
            SELECT id,?,?,?,?,uuid FROM routers WHERE uuid=?""",
            (int(time.time()), actor, reason, encrypted, uuid),
        )
        if not cursor.rowcount:
            raise HTTPException(404, "Устройство удалено")
        db.execute(
            """DELETE FROM snapshots WHERE router_id=(SELECT id FROM routers WHERE uuid=?)
            AND id NOT IN (SELECT id FROM snapshots WHERE router_id=(SELECT id FROM routers WHERE uuid=?)
            ORDER BY id DESC LIMIT 10)""",
            (uuid, uuid),
        )
        return cursor.lastrowid


def redact(text):
    return re.sub(
        r"(?im)^.*(?:password|secret|private|token|key|passwd|authorization|psk|pin\s).*$",
        "[скрыто]",
        text,
    )
