"""Administrative server readings and bounded, minute-resolution trends."""

import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from backend import __version__

STARTED = time.monotonic()
UNITS = ("router-support", "sshd", "ssh", "apache2", "router-support-backup.timer")


def cpu():
    values = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    return sum(values), values[3] + values[4]


def resources(path, previous=None):
    disk = shutil.disk_usage(path.parent)
    info = {
        "disk": round(disk.used * 100 / disk.total, 1),
        "free": disk.free,
        "disk_total": disk.total,
        "disk_used": disk.used,
        "db": path.stat().st_size,
    }
    try:
        mem = dict(re.findall(r"(\w+):\s+(\d+)", Path("/proc/meminfo").read_text()))
        total, available = int(mem["MemTotal"]), int(mem["MemAvailable"])
        if total:
            info.update(
                ram=round(100 - 100 * available / total, 1),
                ram_total=total * 1024,
                ram_available=available * 1024,
                swap_total=int(mem.get("SwapTotal", 0)) * 1024,
                swap_free=int(mem.get("SwapFree", 0)) * 1024,
            )
    except (OSError, ValueError, KeyError):
        pass
    counters = None
    try:
        if previous is None:
            previous = cpu()
            time.sleep(0.15)
        counters = cpu()
        span = counters[0] - previous[0]
        idle = counters[1] - previous[1]
        if span > 0 and 0 <= idle <= span:
            info["cpu"] = round(100 * (span - idle) / span, 1)
    except (OSError, ValueError, IndexError):
        pass
    return info, counters


def activity(db):
    # Look up only the newest observation per router, including never-observed devices.
    states = dict(db.execute("""
        SELECT coalesce(a.status,'unknown'), count(*) FROM routers r
        LEFT JOIN availability a ON a.id=(
            SELECT id FROM availability WHERE router_id=r.id ORDER BY id DESC LIMIT 1
        ) GROUP BY a.status
    """))
    tasks = dict(db.execute("""
        SELECT status,count(*) FROM tasks
        WHERE status IN ('queued','running','sent','owner','waiting') GROUP BY status
    """))
    info = dict(db.execute("""
        SELECT (SELECT count(*) FROM support_sessions WHERE status='active') sessions,
        (SELECT count(*) FROM releases_queue WHERE status IN ('queued','installing','verifying')) updates,
        (SELECT count(*) FROM tasks WHERE status='failed' AND changed>=unixepoch()-86400) failures,
        (SELECT count(*) FROM event_logs WHERE level='ERROR' AND unixepoch(created_at)>=unixepoch()-86400) errors
    """).fetchone())
    info.update(
        devices=sum(states.values()),
        online=states.get("online", 0),
        degraded=states.get("degraded", 0),
        offline=states.get("offline", 0),
        unknown=states.get("unknown", 0),
        pending=sum(tasks.values()),
        task_states=tasks,
    )
    return info


def record_sample(database, previous):
    info, counters = resources(database.path, previous)
    stamp = int(time.time()) // 60 * 60
    with database.connect() as db:
        info.update(activity(db))
        db.execute(
            """INSERT OR REPLACE INTO server_samples
               (stamp,cpu,ram,disk,db,online,devices,sessions,pending,updates,errors)
               VALUES (:stamp,:cpu,:ram,:disk,:db,:online,:devices,:sessions,:pending,:updates,:errors)""",
            {"cpu": None, "ram": None, "stamp": stamp, **info},
        )
        db.execute("DELETE FROM server_samples WHERE stamp<=?", (stamp - 86400,))
    return counters


def snapshot(st, history):
    info, _ = resources(st.database.path)
    info.update(
        stamp=int(time.time()),
        uptime=int(time.monotonic() - STARTED),
        version=__version__,
        cores=os.cpu_count(),
        ports=st.settings.reverse_port_end - st.settings.reverse_port_start + 1,
    )
    try:
        info["load"] = [round(v, 2) for v in os.getloadavg()]
        info["host_uptime"] = int(float(Path("/proc/uptime").read_text().split()[0]))
    except (OSError, ValueError, IndexError, AttributeError):
        pass
    try:
        info["backup"] = int(Path("/var/lib/router-support-backup/verified").read_text())
    except (OSError, ValueError):
        pass
    try:
        states = subprocess.run(
            ["systemctl", "is-active", *UNITS], capture_output=True, timeout=2, text=True
        ).stdout.splitlines()
        info["services"] = dict(zip(UNITS, states))
    except (OSError, subprocess.TimeoutExpired):
        pass
    with st.database.connect() as db:
        info.update(activity(db))
        prev = db.execute(
            "SELECT bytes,hour FROM db_sizes WHERE hour <= unixepoch()/3600-24 ORDER BY hour DESC LIMIT 1"
        ).fetchone()
        if prev:
            info.update(growth=info["db"] - prev[0], baseline=prev[1] * 3600)
        info["tunnels"] = sum(
            st.session_manager.tunnel_is_listening(x[0])
            for x in db.execute("SELECT ssh_port FROM routers")
        )
        info["errors_by_category"] = dict(db.execute("""
            SELECT category,count(*) FROM event_logs WHERE level='ERROR'
            AND unixepoch(created_at)>=unixepoch()-86400
            GROUP BY category ORDER BY count(*) DESC LIMIT 5
        """))
        if history:
            info["history"] = [
                dict(row) for row in db.execute(
                    "SELECT * FROM server_samples WHERE stamp>unixepoch()-86400 ORDER BY stamp"
                )
            ]
    return info
