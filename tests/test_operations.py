import subprocess
from unittest.mock import Mock

import pytest
from test_api import UUID
from test_desk import user
from test_workspace import ADMIN, BASE, site

from backend.api import operations as ops
from backend.services.availability import monitor


def test_repair(site, monkeypatch):
    client, state, device = site

    def send():
        return client.post(
            "/api/routers/heartbeat", headers=device, json={"uuid": UUID, "recovery_capable": True}
        ).json()

    def retry():
        with state.database.connect() as db:
            db.execute("UPDATE ssh_checks SET stamp=stamp-30")
        return send()["reconnect"]

    assert client.post(BASE + "/repair", headers=ADMIN).status_code == 409
    monkeypatch.setattr(ops, "banner", lambda p: False)
    assert not send()["reconnect"]
    monitor(state.session_manager)
    assert client.get(BASE, headers=ADMIN).json()["status"] == "degraded"
    assert not retry()
    assert retry()
    assert not retry()
    assert client.post(BASE + "/repair", headers=ADMIN).status_code == 409
    monkeypatch.setattr(ops, "banner", lambda p: True)
    with state.database.connect() as db:
        db.execute("UPDATE ssh_checks SET last_retry=0")
    assert not retry()
    assert client.get(BASE, headers=ADMIN).json()["ssh_last_success"] > 0
    assert client.post(BASE + "/repair", headers=ADMIN).is_success
    assert retry()
    assert client.get(BASE + "/actions", headers=ADMIN).json()[0]["status"] == "sent"
    history = client.get(BASE + "/timeline", headers=ADMIN).json()
    assert any("три проверки" in x["detail"] for x in history)
    assert (
        client.get(BASE + "/timeline?kind=Действие&actor=bootstrap", headers=ADMIN).json()[0][
            "actor"
        ]
        == "bootstrap"
    )


def test_tasks(site, monkeypatch):
    client, state, _ = site
    mgr = state.session_manager
    other = user(client, "other")
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
          (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
          VALUES (1,datetime('now'),datetime('now','+1 hour'),'active','test',31011,31012,31013)""")
        db.execute("INSERT INTO support_owners VALUES(1,'bootstrap',0)")
    monkeypatch.setattr(mgr, "access_spec", lambda r: (1, []))
    with state.database.connect() as db:
        db.execute("UPDATE routers SET agent_version='2026.12.27.4'")
    run = Mock()
    run.remote.return_value = b"auto"
    monkeypatch.setattr(ops, "snapshot", run.snapshot)
    monkeypatch.setattr(ops, "remote", run.remote)
    url = BASE + "/actions"
    payload = dict(kind="dns", value="9.9.9.9 1.1.1.1", delay=5, confirm=True)
    assert other.post(url, json=payload).status_code == 403
    assert client.post(url, headers=ADMIN, json=dict(payload, delay=70)).status_code == 409
    assert client.post(url, headers=ADMIN, json=dict(payload, confirm=False)).status_code == 422

    def queue():
        res = client.post(url, headers=ADMIN, json=payload)
        assert res.is_success, res.text
        return res.json()["id"]

    task = queue()
    ops.process(mgr)
    run.remote.assert_not_called()
    assert client.post(f"{url}/{task}/cancel", headers=ADMIN).is_success

    def due():
        ident = queue()
        with state.database.connect() as db:
            db.execute("UPDATE tasks SET due=unixepoch() WHERE id=?", (ident,))
        ops.process(mgr)
        return client.get(url, headers=ADMIN).json()[0]["status"]

    assert due() == "waiting"
    assert client.get(url, headers=ADMIN).json()[0]["previous"] == "auto"
    with state.database.connect() as db:
        db.execute("UPDATE tasks SET status='confirmed' WHERE status='waiting'")
    assert [c[0] for c in run.mock_calls] == ["snapshot", "remote"]
    assert "uci commit network" in run.remote.call_args.args[2]
    ident = queue()
    with state.database.connect() as db:
        db.execute("UPDATE tasks SET due=unixepoch() WHERE id=?", (ident,))
        db.execute("UPDATE support_sessions SET status='stopped'")
    ops.process(mgr)
    assert client.get(url, headers=ADMIN).json()[0]["status"] == "cancelled"
    run.remote.assert_called_once()


@pytest.mark.parametrize(
    "kind,value", [("dns", "1.1.1.1"), ("dns", "auto"), ("channel", "radio1 36"), ("reboot", "")]
)
def test_action_syntax(kind, value):
    subprocess.run(["sh", "-n"], input=ops.script(kind, value), text=True, check=True)
    with pytest.raises(ops.HTTPException):
        ops.script(kind, value + " invalid")


def test_network_parser():
    sample = b"""RADIO
wireless.radio0.band='5g'
DNS
1.1.1.1
LEASE
100 11:22:33:44:55:66 192.168.1.2 TV *
NEIGH
192.168.1.2 dev br-lan lladdr 11:22:33:44:55:66 REACHABLE
WIFI phy0-ap0
channel 36 (5180 MHz), width: 80 MHz
noise: -90 dBm
channel active time: 100 ms
channel busy time: 87 ms
Station 11:22:33:44:55:66 (on phy0-ap0)
signal: -56 dBm
tx bitrate: 120 MBit/s
END"""
    parsed = ops.network(sample)
    assert parsed["wifi"][0]["load"] == 87
    assert parsed["stations"]["11:22:33:44:55:66"]["signal"] == "-56 dBm"
    assert parsed["radios"]["radio0"]["band"] == "5g"


def test_customer_data_and_server(site):
    client, state, _ = site
    url = "/api/clients"
    data = dict(
        name="Office", priority="high", contacts="Second", sites="Address", instructions="Call"
    )
    cid = client.post(url, headers=ADMIN, json=data).json()["id"]
    assert client.get(url, headers=ADMIN).json()[0]["instructions"] == "Call"
    csv = "name;priority\nOffice;high\nShop;urgent"
    for confirm in [False, True]:
        res = client.post(
            "/api/client-import", headers=ADMIN, json=dict(content=csv, confirm=confirm)
        )
        assert res.json() == dict(added=1, skipped=1)
    path = f"{url}/{cid}/files"
    assert client.post(path + "?name=a.pdf", headers=ADMIN, content=b"wrong").status_code == 422
    assert client.post(path + "?name=a.pdf", headers=ADMIN, content=b"%PDF-demo").is_success
    ident = client.get(path, headers=ADMIN).json()[0]["id"]
    assert client.get(f"{path}/{ident}", headers=ADMIN).content == b"%PDF-demo"
    assert client.post(f"{path}/{ident}/remove", headers=ADMIN).is_success
    assert client.get("/api/infrastructure", headers=ADMIN).json()["devices"] == 2
    assert user(client, "engineer").get("/api/infrastructure").status_code == 403


def test_read_only_network_and_alias(site, monkeypatch):
    client, state, _ = site
    url = BASE + "/network"
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
          (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
          VALUES (1,datetime('now'),datetime('now','+1 hour'),'active','test',31011,31012,31013)""")
        db.execute("INSERT INTO support_owners VALUES(1,'bootstrap',0)")
    mac = "11:22:33:44:55:66"
    monkeypatch.setattr(
        ops,
        "remote",
        lambda *args: (
            b"100\nLEASE\n120 11:22:33:44:55:66 192.168.1.2 TV *\n90 11:22:33:44:55:77 192.168.1.5 OLD *\n"
        ),
    )
    assert list(client.post(url, headers=ADMIN).json()["stations"]) == [mac]
    alias = dict(mac=mac, name="TV")
    assert client.post(BASE + "/alias", headers=ADMIN, json=alias).status_code == 404
    assert client.post(url + "?remember=true", headers=ADMIN).is_success
    assert client.post(BASE + "/alias", headers=ADMIN, json=alias).is_success
    assert client.post(url, headers=ADMIN).json()["stations"][mac]["alias"] == "TV"
    assert client.post(BASE + "/forget", headers=ADMIN).is_success
    assert "alias" not in client.post(url, headers=ADMIN).json()["stations"][mac]


def test_timeline_ticket(site):
    client, _, _ = site
    cid = client.post(
        "/api/clients", headers=ADMIN, json={"name": "Test", "routers": [UUID]}
    ).json()["id"]
    url = f"/api/clients/{cid}/cases"
    data = dict(router_uuid=UUID, note="Problem", state="new")
    ident = client.post(url, headers=ADMIN, json=data).json()["id"]
    assert client.put(f"{url}/{ident}", headers=ADMIN, json=dict(data, state="closed")).is_success
    rows = client.get(BASE + f"/timeline?ticket={ident}", headers=ADMIN).json()
    assert len(rows) == 2
    assert all(r["ticket"] == ident for r in rows)


def test_banner_partial(monkeypatch):
    from unittest.mock import MagicMock

    conn = MagicMock()
    conn.__enter__.return_value.recv.side_effect = [b"SS", b"H-2.0-", b""]
    monkeypatch.setattr(ops.socket, "create_connection", lambda *a, **kw: conn)
    assert ops.banner(22001)
    assert not ops.banner(22001)


@pytest.fixture
def manual_sample(monkeypatch):
    # Disable the startup sample before TestClient starts. Both writers would
    # otherwise replace the same minute, making the CPU assertion timing-dependent.
    from backend.services import infrastructure

    record = infrastructure.record_sample
    monkeypatch.setattr(infrastructure, "record_sample", lambda database, previous: previous)
    return record


def test_server_samples_and_activity(manual_sample, site, monkeypatch):
    from backend.services import infrastructure

    client, state, _ = site
    monkeypatch.setattr(infrastructure, "cpu", lambda: (200, 125))
    with state.database.connect() as db:
        db.execute("INSERT OR REPLACE INTO server_samples(stamp) VALUES(unixepoch()-90000)")
        db.execute("INSERT INTO event_logs(created_at,level,category,message) VALUES(datetime('now'),'ERROR','test','failure')")
        db.execute("INSERT INTO availability(router_id,status,observed_at) VALUES(1,'offline',datetime('now'))")
        db.execute("INSERT INTO availability(router_id,status,observed_at) VALUES(1,'degraded',datetime('now'))")
    manual_sample(state.database, (100, 50))
    data = client.get("/api/infrastructure?history=true", headers=ADMIN).json()
    assert data["disk_total"] >= data["disk_used"] > 0
    assert data["degraded"] == 1
    assert data["online"] + data["offline"] + data["degraded"] + data["unknown"] == data["devices"]
    assert data["errors_by_category"]["test"] == 1
    assert data["history"][-1]["cpu"] == 25
    assert data["history"][-1]["db"] > 0
    with state.database.connect() as db:
        assert not db.execute("SELECT 1 FROM server_samples WHERE stamp<=unixepoch()-86400").fetchone()
    assert "history" not in client.get("/api/infrastructure", headers=ADMIN).json()


@pytest.mark.parametrize("decision", ["confirm", "rollback"])
def test_guard_after_wan_reconnect(site, monkeypatch, decision):
    client, state, _ = site
    manager = state.session_manager
    call = Mock(return_value=b"auto")
    monkeypatch.setattr(ops, "snapshot", Mock())
    monkeypatch.setattr(ops, "remote", call)
    monkeypatch.setattr(manager, "access_spec", lambda uuid: (1, []))

    def connect(actor):
        with state.database.connect() as db:
            db.execute("UPDATE routers SET agent_version='2026.12.28.2'")
            db.execute("UPDATE support_sessions SET status='failed' WHERE status='active'")
            sid = db.execute("""INSERT INTO support_sessions
              (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
              VALUES (1,datetime('now'),datetime('now','+1 hour'),'active',hex(randomblob(16)),31011,31012,31013)""").lastrowid
            db.execute("INSERT INTO support_owners VALUES(?,?,0)", (sid, actor))
            return sid

    assert connect("bootstrap") == 1
    url = BASE + "/actions"
    submitted = client.post(url, headers=ADMIN, json=dict(kind="dns", value="9.9.9.9", confirm=True))
    assert submitted.is_success, submitted.text
    ident = submitted.json()["id"]
    ops.process(manager)
    path = f"{url}/{ident}/decision"

    def decide(value):
        return client.post(path, headers=ADMIN, json={"decision": value})

    assert decide("check").status_code == 409  # no new heartbeat
    with state.database.connect() as db:
        db.execute("UPDATE tasks SET changed=unixepoch()-10 WHERE id=?", (ident,))
        db.execute("UPDATE routers SET last_seen=datetime('now')")
    assert decide("check").is_success
    assert call.call_args.kwargs["expected_sid"] == 1
    call.reset_mock()
    with state.database.connect() as db:
        db.execute("UPDATE support_sessions SET status='failed'")
    assert decide("confirm").status_code == 409
    connect("another")
    assert decide("confirm").status_code == 403
    sid = connect("bootstrap")
    with state.database.connect() as db:
        db.execute("INSERT OR REPLACE INTO equipment(router_id,consent,approved) VALUES(1,1,0)")
    assert decide("confirm").status_code == 409
    call.assert_not_called()
    with state.database.connect() as db:
        db.execute("UPDATE equipment SET approved=unixepoch()+500 WHERE router_id=1")
    with state.database.connect() as db:
        db.execute("UPDATE tasks SET deadline=unixepoch()-1 WHERE id=?", (ident,))
    assert decide(decision).status_code == 409
    call.assert_not_called()
    with state.database.connect() as db:
        db.execute("UPDATE tasks SET deadline=unixepoch()+170 WHERE id=?", (ident,))
    check = decide("check")
    assert check.is_success, check.text
    assert call.call_args.kwargs["expected_sid"] == sid
    state_name = "confirmed" if decision == "confirm" else "rolledback"
    call.return_value = state_name.encode()
    result = decide(decision)
    assert result.is_success, result.text
    assert call.call_args.args[2].endswith(f"guard-{decision} {ident}")
    assert call.call_args.kwargs["expected_sid"] == sid
    task = client.get(url, headers=ADMIN).json()[0]
    assert task["status"] == state_name and task["sid"] == 1
    assert decide(decision).status_code == 409
