import hashlib
import json
import time
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import pyotp
import pytest
from fastapi.testclient import TestClient
from test_api import SECOND_UUID, UUID
from test_workspace import ADMIN, BASE, site

from backend.api import desk, sessions, transfers
from backend.services import session_manager


def user(client, name):
    payload = client.post(
        "/api/accounts", headers=ADMIN, json={"name": name, "role": "engineer"}
    ).json()
    with_auth = TestClient(client.app, base_url="https://testserver", client=("127.0.0.1", 50000))
    assert with_auth.post(
        "/api/auth/login",
        headers={
            "Authorization": "Bearer " + payload["token"],
            "X-OTP": pyotp.TOTP(payload["otp"]).now(),
        },
    ).is_success
    return with_auth


def test_engineers_work_on_different_devices(site, monkeypatch):
    client, state, _ = site
    a = user(client, "alex")
    b = user(client, "mira")
    mgr = state.session_manager
    monkeypatch.setattr(mgr, "_probe_router_services", lambda _: set())
    monkeypatch.setattr(mgr, "_write_known_host", lambda *_: None)
    monkeypatch.setattr(sessions, "snapshot", lambda *_: None)
    monkeypatch.setattr(mgr, "terminate_process", lambda p: None)
    monkeypatch.setattr(
        session_manager.subprocess, "Popen", lambda *a, **kw: Mock(pid=123, poll=lambda: None)
    )
    second = "/api/routers/" + SECOND_UUID
    first = a.post(BASE + "/support/start")
    assert first.is_success, first.text
    ident = first.json()["id"]
    assert a.post(second + "/support/start").status_code == 409
    assert b.post(BASE + "/support/start").status_code == 409
    other = b.post(second + "/support/start")
    assert other.is_success, other.text
    assert {x["actor"] for x in a.get("/api/sessions/active").json()} == {"alex", "mira"}
    for suffix in ["/terminal/ticket", "/diagnostics", "/backups"]:
        assert b.post(BASE + suffix).status_code == 403
    assert b.get(BASE + "/files").status_code == 403
    url = f"/api/sessions/{ident}"
    assert b.post(url + "/stop").status_code == 403
    assert b.post(url + "/extend").status_code == 403
    assert a.post(url + "/extend").is_success
    with state.database.connect() as db:
        db.execute("INSERT INTO equipment(router_id,consent,approved) VALUES(1,1,0)")
    assert a.post(url + "/extend").status_code == 409
    assert a.post(url + "/stop").is_success
    assert len(b.get("/api/sessions/active").json()) == 1
    assert b.post(f"/api/sessions/{other.json()['id']}/stop").is_success


def test_alerts_lifecycle_and_scope(site, monkeypatch):
    client, state, _ = site
    monkeypatch.delenv("ROUTER_SUPPORT_NOTIFY_EMAIL", raising=False)
    assert client.put("/api/desk/rules", headers=ADMIN, json={"temp": 65}).is_success
    now = int(time.time())
    with state.database.connect() as db:
        db.execute("INSERT INTO samples VALUES(1,?,?)", (now, json.dumps({"cpu": 80, "temp": 70})))

    def poll():
        desk.evaluate(state.session_manager)
        return client.get("/api/desk", headers=ADMIN).json()

    assert poll()["trends"][UUID] == [80]
    items = poll()["alerts"]
    assert len(items) == 1 and items[0]["kind"] == "temp"
    assert client.post(f"/api/desk/alerts/{items[0]['id']}/accept", headers=ADMIN).is_success
    assert poll()["alerts"][0]["actor"] == "bootstrap"
    assert client.post(BASE + "/maintenance", headers=ADMIN).is_success
    assert poll()["alerts"] == []
    assert client.post(BASE + "/maintenance?minutes=0", headers=ADMIN).is_success
    with state.database.connect() as db:
        db.execute("UPDATE samples SET data='{}'")
    assert poll()["alerts"][0]["ended"]
    assert client.get("/api/desk").status_code == 403


def test_cases_pagination_and_device_history(site):
    client, state, device = site
    cid = client.post(
        "/api/clients", headers=ADMIN, json={"name": "Дом", "routers": [UUID]}
    ).json()["id"]
    path = f"/api/clients/{cid}/cases"
    data = {"note": "Связь", "router_uuid": UUID}
    assert (
        client.post(path, headers=ADMIN, json={**data, "router_uuid": SECOND_UUID}).status_code
        == 409
    )
    for _ in range(11):
        resp = client.post(path, headers=ADMIN, json=data)
        assert resp.is_success, resp.text
    assert len(client.get(path + "?page=2", headers=ADMIN).json()["items"]) == 1
    assert client.get("/api/cases?state=open", headers=ADMIN).json()["total"] == 11
    assert client.put(
        path + "/" + str(resp.json()["id"]),
        headers=ADMIN,
        json={**data, "result": "Готово", "state": "resolved"},
    ).is_success
    assert client.get("/api/cases?state=resolved&q=дом", headers=ADMIN).json()["total"] == 1
    assert client.get("/api/cases?state=open", headers=ADMIN).json()["total"] == 10
    assert client.get("/api/cases?mine=true", headers=ADMIN).json()["total"] == 0
    me = client.get("/api/accounts/me", headers=ADMIN).json()["name"]
    assert client.post(path, headers=ADMIN, json={**data, "assignee": me}).is_success
    assert client.get("/api/cases?mine=true&state=open", headers=ADMIN).json()["total"] == 1
    now = datetime.now(UTC)
    with state.database.connect() as db:
        for i, status in [(60, "online"), (30, "degraded")]:
            db.execute(
                "INSERT INTO availability(router_id,status,observed_at) VALUES(1,?,?)",
                (status, (now - timedelta(minutes=i)).isoformat()),
            )
        db.execute(
            "INSERT INTO samples VALUES(1,?,?)", (int(now.timestamp()) - 50, '{"uptime":200}')
        )
        db.execute("UPDATE routers SET public_ip='192.0.2.3' WHERE id=1")
    assert client.post(
        "/api/routers/heartbeat", headers=device, json={"uuid": UUID, "metrics": {"uptime": 1}}
    ).is_success
    result = client.get(BASE + "/reliability", headers=ADMIN).json()
    assert result["outages"] == 1 and result["periods"][0]["percent"] == pytest.approx(50, abs=0.1)
    assert any("uptime" in x["detail"] for x in result["changes"])


def test_managed_upload_verification_and_deletion(site, monkeypatch):
    client, state, _ = site
    now = datetime.now(UTC)
    with state.database.connect() as db:
        db.execute(
            """INSERT INTO support_sessions(router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
            VALUES(1,?,?,'active','test',31011,31012,31013)""",
            (now.isoformat(), (now + timedelta(hours=1)).isoformat()),
        )
    monkeypatch.setattr(state.session_manager, "access_spec", lambda *a, **kw: (1, []))
    monkeypatch.setattr(transfers, "copy_file", lambda *args: "scp -O")
    digest = hashlib.sha256(b"data").hexdigest().encode()
    calls = []

    def remote(manager, uuid, cmd, **kwargs):
        calls.append(cmd)
        if "df -k" in cmd:
            return b"8192\n"
        if "sha256sum" in cmd:
            return digest
        return b""

    monkeypatch.setattr(transfers, "remote", remote)

    def upload():
        return client.post(
            BASE + "/scp?filename=test&transfer_id=" + UUID,
            headers={**ADMIN, "Content-Type": "application/octet-stream"},
            content=b"data",
        )

    result = upload().json()
    assert "verified" in result, result
    assert result["verified"] and not state.session_manager.transfers
    url = BASE + "/files/" + result["path"].split("/")[-1]
    assert client.delete(BASE + "/files/system", headers=ADMIN).status_code == 400
    assert client.delete(url, headers=ADMIN).is_success
    assert client.delete(url, headers=ADMIN).status_code == 404
    digest = b"bad"
    assert upload().status_code == 502
