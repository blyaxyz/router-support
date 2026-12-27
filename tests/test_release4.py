import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from test_api import UUID
from test_workspace import ADMIN, BASE, site

from backend.api import operations as ops
from backend.database import Database
from backend.services.insights import incidents


@pytest.mark.parametrize("event", ["confirm", "rollback", "timeout", "boot"])
def test_guard(tmp_path, event):
    source = Path("openwrt-agent/files/router-support").read_text()
    functions = source[source.index("guard_finish()") : source.index("collect_metrics()")]
    functions = (
        functions.replace("/etc/config/", "./")
        .replace("/tmp/router-support-", "./marker-")
        .replace("/proc/uptime", "clock")
    )
    functions = functions.replace(
        'sleep 180; /usr/sbin/router-support guard-rollback "$id"', "true"
    )
    trigger = {
        "confirm": "guard_finish 17 confirm",
        "rollback": "guard_finish 17 rollback",
        "timeout": "echo 291 >clock; guard_check",
        "boot": "rm marker-guard-17; guard_check",
    }[event]
    subprocess.run(
        [
            "sh",
            "-eu",
            "-c",
            """CONFIG_DIR=.
guard_dir=./network-guard
sync(){ :; }
uci(){ :; }
wifi(){ :; }
log(){ echo "$*"; }
echo 100 >clock
echo original >wireless
"""
            + functions
            + """
guard_begin 17 wireless
echo changed >wireless
if guard_finish 19 confirm; then exit 1; fi
"""
            + trigger,
        ],
        cwd=tmp_path,
        check=True,
    )
    assert (tmp_path / "wireless").read_text().strip() == (
        "changed" if event == "confirm" else "original"
    )
    assert (tmp_path / "network-result").read_text().strip() == (
        "17 confirmed" if event == "confirm" else "17 rolledback"
    )
    assert not (tmp_path / "network-guard").exists()


def test_parallel_queue(tmp_path, monkeypatch):
    database = Database(tmp_path / "fleet.sqlite")
    database.initialize()
    manager = SimpleNamespace(database=database)
    with database.connect() as db:
        for i in range(1, 13):
            db.execute(
                "INSERT INTO routers(uuid,name,ssh_port,public_key,token_digest,created_at,last_seen) VALUES(?,?,?,'pub','digest',datetime('now'),datetime('now'))",
                (str(i), str(i), 22000 + i),
            )
            db.execute(
                """INSERT INTO support_sessions
            (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
            VALUES (?,datetime('now'),datetime('now','+1 hour'),'active',?,31011,31012,31013)""",
                (i, str(i)),
            )
            name = "operator" + str(i)
            db.execute(
                "INSERT INTO accounts(name,role,digest,expires) VALUES(?,'engineer',?,0)",
                (name, name),
            )
            db.execute("INSERT INTO support_owners VALUES(?,?,0)", (i, name))
            db.execute(
                "INSERT INTO tasks(router_id,sid,actor,kind,value,due,changed,status) VALUES(?,?,?,'dns','auto',unixepoch(),unixepoch(),'queued')",
                (i, i, name),
            )
    barrier = threading.Barrier(4, timeout=5)
    calls = []

    def snapshot(m, uuid, *args, **kw):
        calls.append(uuid)
        barrier.wait()

    monkeypatch.setattr(ops, "snapshot", snapshot)
    monkeypatch.setattr(ops, "remote", lambda *a, **kw: b"auto")
    with ThreadPoolExecutor(4) as executor:
        assert all(list(executor.map(ops.process, [manager] * 12)))
    assert len(set(calls)) == 12
    with database.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM tasks WHERE status='waiting'").fetchone()[0] == 12


def test_inventory_delta_and_quality(site):
    client, state, device = site
    url = "/api/routers?delta="
    packet = client.get(url + "initial", headers=ADMIN).json()
    assert len(packet["items"]) == 2
    assert client.get(url + packet["revision"], headers=ADMIN).json()["items"] == []
    assert client.post(
        "/api/routers/heartbeat",
        headers=device,
        json={
            "uuid": UUID,
            "metrics": {"loss": 10, "cpu": 92},
            "quality": {"jitter": 3, "second": 1, "dns_ms": 32, "probe": 1000},
        },
    ).is_success
    changes = client.get(url + packet["revision"], headers=ADMIN).json()["items"]
    assert len(changes) == 1 and changes[0]["health"]["value"] <= 75
    assert client.get(BASE + "/connectivity", headers=ADMIN).json()["last"]["dns_ms"] == 32
    assert client.get(BASE + "/metrics?metric=jitter", headers=ADMIN).json()[0]["jitter"] == 3


def test_group():
    rows = [
        dict(
            uuid=str(i),
            kind="offline",
            started=stamp,
            ip_region="",
            ip_city="",
            ip_isp="ISP",
            agent_version="",
            model="",
            reason=None,
        )
        for i, stamp in enumerate([1, 100, 150, 500, 700])
    ]
    assert incidents(rows) == [
        dict(kind="offline", started=1, devices=["0", "1", "2"], hints=["ISP"])
    ]


def test_task_permissions_and_receipt(site, monkeypatch):
    client, state, device = site
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
            (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
            VALUES (1,datetime('now'),datetime('now','+1 hour'),'active','test',31011,31012,31013)""")
        db.execute("INSERT INTO support_owners VALUES(1,'bootstrap',0)")
    monkeypatch.setattr(state.session_manager, "access_spec", lambda uuid: (1, []))
    url = BASE + "/actions"
    payload = dict(kind="key", value="main", password="test-only-credential", delay=5, confirm=True)
    assert client.post(url, headers=ADMIN, json=payload).status_code == 409
    with state.database.connect() as db:
        db.execute("UPDATE routers SET agent_version='2026.12.27.4'")
    ident = client.post(url, headers=ADMIN, json=payload).json()["id"]
    assert "secret" not in client.get(url, headers=ADMIN).text
    tasks = client.get("/api/tasks", headers=ADMIN)
    assert tasks.json()["total"] == 1 and payload["password"] not in tasks.text
    with state.database.connect() as db:
        assert (
            payload["password"].encode() not in db.execute("SELECT secret FROM tasks").fetchone()[0]
        )
        db.execute("UPDATE tasks SET status='waiting',deadline=unixepoch()+170,secret=NULL")
    assert client.post(
        "/api/routers/heartbeat",
        headers=device,
        json={"uuid": UUID, "guard_result": str(ident) + " rolledback"},
    ).is_success
    assert client.get(url, headers=ADMIN).json()[0]["status"] == "rolledback"
    assert client.post(
        BASE + "/wifi-card",
        headers=ADMIN,
        json=dict(ssid="network", password="example123", consent=True),
    ).json()["pixels"]


def test_separate_owner_reboot(site, monkeypatch):
    client, state, device = site
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
            (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
            VALUES (1,datetime('now'),datetime('now','+1 hour'),'active','test',31011,31012,31013)""")
        db.execute("INSERT INTO support_owners VALUES(1,'bootstrap',0)")
        db.execute("UPDATE routers SET agent_version='2026.12.27.4'")
    monkeypatch.setattr(state.session_manager, "access_spec", lambda uuid: (1, []))
    url = BASE + "/actions"
    payload = dict(kind="reboot", after_session=True, delay=5, confirm=True)
    task = client.post(url, headers=ADMIN, json=payload).json()["id"]

    def heartbeat(approved):
        return client.post(
            "/api/routers/heartbeat",
            headers=device,
            json={"uuid": UUID, "approved_reboot": approved},
        ).json()["run_reboot"]

    with state.database.connect() as db:
        db.execute("UPDATE tasks SET due=unixepoch()")
    assert heartbeat(task) == 0
    with state.database.connect() as db:
        db.execute("UPDATE support_sessions SET status='stopped'")
    assert heartbeat(0) == 0
    assert heartbeat(task + 1) == 0
    assert heartbeat(task) == task
    assert heartbeat(task) == 0


def test_import_same_name(site):
    client, _, _ = site
    res = client.post(
        "/api/client-import",
        headers=ADMIN,
        json={
            "content": "name;contact;address\nShop;123;A\nShop;234;B\nShop;123;A",
            "confirm": True,
        },
    )
    assert res.json() == dict(added=2, skipped=1)


@pytest.mark.parametrize(
    "kind,value",
    [
        ("key", "main"),
        ("ssid", "main test network"),
        ("guest", "guest on"),
        ("width", "radio0 40"),
        ("radio", "radio1 off"),
    ],
)
def test_wifi_armed(kind, value):
    command = ops.script(kind, value, 10)
    subprocess.run(["sh", "-n"], input=command, text=True, check=True)
    assert command.index("guard-begin 10 wireless") < command.index("uci commit")
