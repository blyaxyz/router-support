import asyncio
import base64
import io
import json
import subprocess
import tarfile
import time
from pathlib import Path

import pyotp
import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
from fastapi.testclient import TestClient
from test_api import PUBLIC_KEY, SECOND_UUID, UUID, settings

from backend.api import maintenance
from backend.main import create_app
from backend.services import rollout
from backend.services.maintenance import unpack
from backend.services.releases import select_releases

ADMIN = {"Authorization": "Bearer engineer-test-token"}
BASE = "/api/routers/" + UUID


@pytest.fixture
def site(tmp_path, monkeypatch):
    (tmp_path / "support_key.pub").write_text(PUBLIC_KEY)
    app = create_app(settings(tmp_path))
    monkeypatch.setattr(app.state.session_manager, "tunnel_is_listening", lambda port: True)
    with TestClient(app, base_url="https://testserver", client=("127.0.0.1", 50000)) as client:
        for i, uuid in enumerate([UUID, SECOND_UUID]):
            registered = client.post(
                "/api/routers/register",
                headers={"Authorization": "Bearer bootstrap-test-token"},
                json={
                    "uuid": uuid,
                    "hostname": f"test{i}",
                    "agent_version": "2026.12.26.2",
                    "public_key": PUBLIC_KEY + str(i),
                },
            )
            assert registered.status_code == 200
            if not i:
                device = {"Authorization": "Bearer " + registered.json()["device_token"]}
        yield client, app.state, device


@pytest.mark.parametrize("role", ["observer", "engineer", "admin"])
def test_account_roles_otp_and_revocation(site, role):
    client, state, _ = site
    result = client.post(
        "/api/accounts",
        headers=ADMIN,
        json={"name": "ops", "role": role, "scope": UUID if role != "admin" else None, "hours": 1},
    )
    assert result.status_code == 200
    user = result.json()
    headers = {"Authorization": "Bearer " + user["token"]}
    assert client.post("/api/auth/login", headers=headers).status_code == 403
    headers["X-OTP"] = pyotp.TOTP(user["otp"]).now()
    assert client.post("/api/auth/login", headers=headers).status_code == 204
    assert client.post("/api/auth/login", headers=headers).status_code == 403
    assert client.get("/").status_code == 200
    assert client.get("/api/accounts/me").json()["role"] == role
    rows = client.get("/api/routers").json()
    assert len(rows) == (2 if role == "admin" else 1)
    assert client.get("/api/logs/search").status_code == (200 if role == "admin" else 403)
    assert client.get("/api/migration").status_code == (200 if role == "admin" else 403)
    if role != "admin":
        assert client.post("/api/updates/server", json={"tag": "v2099.1.1.1"}).status_code == 403
        assert rows[0]["uuid"] == UUID
        assert client.get("/api/routers/" + SECOND_UUID).status_code == 403
        assert client.get("/api/auth/connection-token").status_code == 403
        assert client.get("/api/accounts").status_code == 403
        assert client.get("/api/clients").status_code == 403
        assert client.get("/api/routers/pending-connections").json() == []
    status = client.put(BASE + "/notes", json={"notes": "test"}).status_code
    assert status == (403 if role == "observer" else 200)
    assert client.delete("/api/accounts/ops", headers=ADMIN).status_code == 200
    assert client.get("/api/accounts/me").status_code == 403


def test_metrics_client_and_consent(site):
    client, state, device = site
    cid = client.post(
        "/api/clients",
        headers=ADMIN,
        json={"name": "Склад", "tags": "Тест", "routers": [UUID, SECOND_UUID]},
    ).json()["id"]
    url = f"/api/clients/{cid}/cases"
    assert client.post(url, headers=ADMIN, json={"note": "Связь восстановлена"}).is_success
    assert client.get(url, headers=ADMIN).json()[0]["actor"] == "bootstrap"
    assert client.put(
        BASE + "/policy", headers=ADMIN, json={"lite": True, "consent": True}
    ).is_success
    assert client.post(BASE + "/support/start", headers=ADMIN).status_code == 409
    pulse = client.post(
        "/api/routers/heartbeat",
        headers=device,
        json={"uuid": UUID, "metrics": {"cpu": 25, "ram": 34}, "owner_approved": True},
    )
    assert pulse.json()["lite_mode"]
    data = client.get(BASE, headers=ADMIN).json()
    assert data["client_id"] == cid and data["approved"] > time.time()
    assert data["metrics"]["ram"] == 34
    assert client.get(BASE + "/metrics?hours=720", headers=ADMIN).json()[0]["cpu"] == 25
    assert client.get(BASE + "/metrics?hours=900", headers=ADMIN).status_code == 422


def archive(name, value):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        entry = tarfile.TarInfo(name)
        entry.size = len(value)
        tar.addfile(entry, io.BytesIO(value))
    return out.getvalue()


def test_encrypted_backups_diff_restore_and_reports(site, monkeypatch):
    client, state, _ = site
    config = iter([b"old", b"new", b"current"])
    applied = []

    def fake(manager, uuid, script, **kwargs):
        if "data" in kwargs:
            applied.append(unpack(kwargs["data"]))
            return b""
        if script == maintenance.DIAGNOSTICS:
            return b"load OK\npassword not-for-report"
        return archive("network", b"option key 'hide-this'\noption hostname " + next(config))

    monkeypatch.setattr("backend.services.maintenance.remote", fake)
    monkeypatch.setattr(maintenance, "remote", fake)
    for _ in range(2):
        assert client.post(BASE + "/backups", headers=ADMIN).is_success
    with state.database.connect() as db:
        assert b"hide-this" not in db.execute("SELECT payload FROM snapshots").fetchone()[0]
    diff = client.get(BASE + "/compare?first=1&second=2", headers=ADMIN).json()["diff"]
    assert "hide-this" not in diff and "old" in diff and "new" in diff
    assert (
        client.post(BASE + "/restore/1", headers=ADMIN, json={"confirm": "no"}).status_code == 422
    )
    assert client.post(BASE + "/restore/1", headers=ADMIN, json={"confirm": UUID}).is_success
    assert len(client.get(BASE + "/backups", headers=ADMIN).json()) == 3
    assert applied[0]["network"].endswith(b"old")
    with pytest.raises(HTTPException):
        unpack(archive("../other", b"test"))
    assert client.post(BASE + "/diagnostics", headers=ADMIN).is_success
    report = client.get(BASE + "/diagnostics", headers=ADMIN).json()[0]
    assert "load OK" in report["report"] and "not-for-report" not in report["report"]


def test_rollout_signature_queue_and_confirm(site, monkeypatch):
    client, state, _ = site
    # This test steps the queue manually.
    monkeypatch.setattr(state, "rollout_ready", asyncio.Event())
    key = Ed25519PrivateKey.generate()
    monkeypatch.setenv(
        "ROUTER_SUPPORT_RELEASE_KEY", base64.b64encode(key.public_key().public_bytes_raw()).decode()
    )
    tag = "v2099.1.1.1"
    content = b'AGENT_VERSION="2099.1.1.1"\n'
    signature = key.sign(tag.encode() + b"\n" + content)
    assert rollout.verify(rollout.public_key(), tag, content, signature) == content
    with pytest.raises(InvalidSignature):
        rollout.verify(rollout.public_key(), tag, content + b"x", signature)
    feed = [{"tag_name": tag, "prerelease": True}]
    assert select_releases(feed) == {}
    state.releases.latest = select_releases(feed, True)

    def inventory():
        return client.get("/api/routers", headers=ADMIN).json()

    assert all(r["agent_tag"] == tag and r["updates_configured"] for r in inventory())
    state.releases.error = "feed unavailable"
    assert all(not r["agent_tag"] for r in inventory())
    state.releases.error = None
    result = client.post(
        "/api/updates/jobs", headers=ADMIN, json={"routers": [UUID, UUID, SECOND_UUID], "tag": tag}
    )
    assert result.json()["count"] == 2
    assert all(r["agent_job"] == "queued" and r["job_version"] == "2099.1.1.1" for r in inventory())
    assert client.delete("/api/updates/jobs/2", headers=ADMIN).is_success
    monkeypatch.setattr(rollout, "artifact", lambda tag: content)
    monkeypatch.setattr(rollout, "snapshot", lambda *a, **kw: 1)
    calls = []
    monkeypatch.setattr(rollout, "remote", lambda *a, **kw: calls.append(a))
    rollout.tick(state.session_manager, state.releases)
    assert len(calls) == 2
    with state.database.connect() as db:
        db.execute("UPDATE releases_queue SET changed=changed-60")
        db.execute("UPDATE routers SET agent_version='2099.1.1.1'")
    rollout.tick(state.session_manager, state.releases)
    assert client.get("/api/updates/jobs", headers=ADMIN).json()["items"][-1]["status"] == "done"
    assert all(r["agent_job"] is None for r in inventory())
    rows = client.get("/api/logs/search?category=agent_update", headers=ADMIN).json()["items"]
    assert "status=done" in rows[0]["message"]
    assert any("status=cancelled" in event["message"] for event in rows)


def test_shell_lite_telemetry(tmp_path):
    script = Path("openwrt-agent/files/router-support").read_text()
    helper = script[script.index("collect_metrics() {") : script.index("\nheartbeat() {")]
    (tmp_path / "stat").write_text("cpu  10 5 5 100 0 0 0 0\n")
    (tmp_path / "uptime").write_text("1200.00 400.00\n")
    (tmp_path / "meminfo").write_text("MemTotal: 65536 kB\nMemAvailable: 32768 kB\n")
    result = subprocess.check_output(
        [
            "sh",
            "-c",
            "set -eu\n"
            + helper.replace("/proc/", str(tmp_path) + "/")
            + '\nLITE_MODE=true; collect_metrics; echo "$METRICS"',
        ],
        text=True,
    )
    assert json.loads("{" + result.strip()[1:] + "}")["metrics"] == {"uptime": 1200, "ram": 32}


def test_expired_access_and_disabled_bootstrap(site, monkeypatch):
    client, state, _ = site
    user = client.post(
        "/api/accounts", headers=ADMIN, json={"name": "manager", "role": "admin", "hours": 1}
    ).json()
    monkeypatch.setenv("ROUTER_SUPPORT_NAMED_ONLY", "1")
    assert client.get("/api/accounts", headers=ADMIN).status_code == 403
    assert client.post("/api/auth/login", headers=ADMIN).status_code == 403
    headers = {"Authorization": "Bearer " + user["token"], "X-OTP": pyotp.TOTP(user["otp"]).now()}
    assert client.post("/api/auth/login", headers=headers).is_success
    assert client.get("/api/accounts").is_success
    with state.database.connect() as db:
        db.execute("UPDATE accounts SET expires=1")
    assert client.get("/api/accounts").status_code == 403
    assert client.get("/workspace.js").status_code == 403


def test_queue_respects_offline_and_missing_approval(site, monkeypatch):
    client, state, _ = site
    # This test steps the queue manually.
    monkeypatch.setattr(state, "rollout_ready", asyncio.Event())
    tag = "v2099.1.1.2"
    state.releases.latest = select_releases([{"tag_name": tag}])
    monkeypatch.setenv("ROUTER_SUPPORT_RELEASE_KEY", base64.b64encode(bytes(32)).decode())
    client.put(BASE + "/policy", headers=ADMIN, json={"lite": True, "consent": True})
    client.post(
        "/api/updates/jobs", headers=ADMIN, json={"routers": [UUID, SECOND_UUID], "tag": tag}
    )
    with state.database.connect() as db:
        db.execute(
            "UPDATE routers SET last_seen='2020-01-01T00:00:00+00:00' WHERE uuid=?", (SECOND_UUID,)
        )
    rollout.tick(state.session_manager, state.releases)
    assert all(
        j["status"] == "queued"
        for j in client.get("/api/updates/jobs", headers=ADMIN).json()["items"]
    )
    with state.database.connect() as db:
        db.execute(
            "UPDATE releases_queue SET status='verifying',changed=changed-200 WHERE router_id=1"
        )
    # The old agent still sending heartbeats is not proof of a restart.
    with state.database.connect() as db:
        ident = db.execute("SELECT id FROM releases_queue WHERE router_id=1").fetchone()[0]
    for proof, expected in [
        (b"", "verifying"),
        (b"unrelated", "verifying"),
        (f"{ident}:2099.1.1.2:2026.12.26.2\n".encode(), "rollback"),
    ]:
        monkeypatch.setattr(rollout, "remote", lambda *a, **kw: proof)
        rollout.tick(state.session_manager, state.releases)
        with state.database.connect() as db:
            assert (
                db.execute("SELECT status FROM releases_queue WHERE router_id=1").fetchone()[0]
                == expected
            )


def test_file_listing_and_download(site, monkeypatch):
    client, _, _ = site

    def listing(manager, uuid, command, *, timeout=None):
        return b"2300\n4 test.cfg\n" if "df -k" in command else b"data"

    monkeypatch.setattr("backend.api.transfers.remote", listing)
    result = client.get(BASE + "/files", headers=ADMIN).json()
    assert result == {"free": 2355200, "files": [{"name": "test.cfg", "bytes": 4}]}
    assert client.get(BASE + "/download?name=test.cfg", headers=ADMIN).content == b"data"
    assert client.get(BASE + "/download?name=../test.cfg", headers=ADMIN).status_code == 422


def test_release_tools_roundtrip(tmp_path):
    import sys

    script = [sys.executable, "scripts/release-signature.py"]
    key = str(tmp_path / "local-test-key")
    public = subprocess.check_output([*script, "init", "--key", key], text=True).strip()
    version = subprocess.check_output(
        ["sh", "openwrt-agent/files/router-support", "version"], text=True
    ).strip()
    tag = f"openwrt-agent-{version}"
    artifact = tmp_path / "router-support"
    artifact.write_bytes(Path("openwrt-agent/files/router-support").read_bytes())
    common = ["--tag", tag, "--file", str(artifact)]
    subprocess.run([*script, "sign", "--key", key, *common], check=True)
    subprocess.run([*script, "verify", "--public", public, *common], check=True)
    assert rollout.verify(
        rollout.Ed25519PublicKey.from_public_bytes(base64.b64decode(public)),
        tag,
        artifact.read_bytes(),
        (tmp_path / "router-support.sig").read_bytes(),
    )


def test_staged_agent_and_watchdog(tmp_path):
    """Run the same shell commands with a fixture tree, without procd or SSH."""
    root = tmp_path / "sbin"
    root.mkdir()
    target = root / "router-support"
    target.write_text("#!/bin/sh\necho old\n")
    init = tmp_path / "service"
    init.write_text("# router-support.previous\n")
    stage = rollout.STAGE.replace("/usr/sbin", str(root)).replace(
        "/etc/init.d/router-support", str(init)
    )
    stage = stage.replace("JOB_RECEIPT", "14:2027.1.1.1:2026.12.26.2")
    body = b"#!/bin/sh\necho new\n"
    truncated = subprocess.run(["sh", "-c", stage.replace("SIZE", str(len(body)))], input=body[:-1])
    assert truncated.returncode != 0 and "old" in target.read_text()
    subprocess.run(["sh", "-c", stage.replace("SIZE", str(len(body)))], input=body, check=True)
    assert "new" in target.read_text()
    assert not (root / "router-support.rollback").exists()
    init_src = Path("openwrt-agent/files/router-support.init").read_text()
    rollback = init_src.split("procd_set_param command /bin/sh -c '", 1)[1].split("'", 1)[0]
    rollback = rollback.replace("/usr/sbin", str(root)).replace("sleep 150", ":")
    rollback = rollback.replace("/etc/init.d/router-support restart", ":")
    subprocess.run(["sh", "-c", "logger() { :; }\n" + rollback], check=True)
    assert "old" in target.read_text() and not (root / "router-support.previous").exists()
    assert (root / "router-support.rollback").read_text().strip() == "14:2027.1.1.1:2026.12.26.2"


def test_active_updates_are_not_lost_behind_history(site, monkeypatch):
    client, state, _ = site
    monkeypatch.setattr(state, "rollout_ready", asyncio.Event())
    with state.database.connect() as db:
        db.executemany(
            "INSERT INTO releases_queue(router_id, status) VALUES (1, ?)",
            [("queued",)] + [("done",)] * 305,
        )
    jobs = client.get("/api/updates/jobs", headers=ADMIN).json()["items"]
    assert len(jobs) == 301
    assert jobs[-1]["status"] == "queued"
    assert jobs[-1]["uuid"] == UUID


def test_lost_restart_is_not_a_rollback(site, monkeypatch):
    client, state, _ = site
    # This test steps the queue manually.
    monkeypatch.setattr(state, "rollout_ready", asyncio.Event())
    tag = "v2099.1.1.2"
    state.releases.latest = select_releases([{"tag_name": tag}])
    monkeypatch.setenv("ROUTER_SUPPORT_RELEASE_KEY", base64.b64encode(bytes(32)).decode())
    assert client.post(
        "/api/updates/jobs", headers=ADMIN, json={"routers": [UUID], "tag": tag}
    ).is_success
    monkeypatch.setattr(rollout, "artifact", lambda _: b"fixture")
    monkeypatch.setattr(rollout, "snapshot", lambda *a, **kw: None)

    def simulate(manager, uuid, command, **kwargs):
        if command == rollout.RESTART:
            raise OSError("restart not sent")
        return b""

    monkeypatch.setattr(rollout, "remote", simulate)
    rollout.tick(state.session_manager, state.releases)
    for elapsed, expected in [(200, "verifying"), (301, "failed")]:
        with state.database.connect() as db:
            db.execute("UPDATE releases_queue SET changed=?", (int(time.time()) - elapsed,))
        rollout.tick(state.session_manager, state.releases)
        assert (
            client.get("/api/updates/jobs", headers=ADMIN).json()["items"][0]["status"] == expected
        )


def test_snapshot_migration_and_reenrolment(site, monkeypatch):
    client, state, _ = site
    content = archive("network", b"option hostname office")
    monkeypatch.setattr("backend.services.maintenance.remote", lambda *a, **kw: content)
    assert client.post(BASE + "/backups", headers=ADMIN).is_success
    # Simulate the original schema, then upgrade before the UUID changes.
    with state.database.connect() as db:
        db.execute("ALTER TABLE snapshots DROP COLUMN source_uuid")
        db.execute("UPDATE routers SET mac_address='AA:BB:CC:DD:EE:FF' WHERE uuid=?", (UUID,))
    state.database.initialize()
    new_uuid = "6a3d8ef3-cc9d-487e-9161-640f637235ff"
    registered = client.post(
        "/api/routers/register",
        headers={"Authorization": "Bearer bootstrap-test-token"},
        json={
            "uuid": new_uuid,
            "mac_address": "AA:BB:CC:DD:EE:FF",
            "hostname": "office",
            "public_key": PUBLIC_KEY + "0",
        },
    )
    assert registered.is_success
    state.database.initialize()
    url = "/api/routers/" + new_uuid
    assert client.post(url + "/backups", headers=ADMIN).is_success
    assert client.get(url + "/compare?first=1&second=2", headers=ADMIN).json() == {"diff": ""}
    assert (
        client.get(
            "/api/routers/" + SECOND_UUID + "/compare?first=1&second=2", headers=ADMIN
        ).status_code
        == 404
    )
    restored = []
    monkeypatch.setattr(maintenance, "remote", lambda *a, **kw: restored.append(unpack(kw["data"])))
    assert client.post(url + "/restore/1", headers=ADMIN, json={"confirm": new_uuid}).is_success
    assert restored == [{"network": b"option hostname office"}]


def test_charts_retain_real_extrema(site):
    client, state, _ = site
    start = int(time.time()) // 240 * 240 - 480
    with state.database.connect() as db:
        db.executemany(
            "INSERT INTO samples(router_id,stamp,data) VALUES(1,?,?)",
            [
                (start + i * 60, json.dumps({"cpu": cpu, "flash": flash}))
                for i, (cpu, flash) in enumerate([(99, 1000), (7, 1), (3, 1500), (4, 1100)])
            ],
        )
    for hours in (1, 24, 168, 720):
        url = f"{BASE}/metrics?hours={hours}"
        values = client.get(url + "&metric=cpu", headers=ADMIN).json()
        assert max(r["cpu"] for r in values) == 99
        assert min(r["cpu"] for r in values) == 3
        assert values[-1] == {"stamp": start + 180, "cpu": 4}
        assert [row["stamp"] for row in values] == sorted(set(row["stamp"] for row in values))
        combined = client.get(url, headers=ADMIN).json()
        assert min(row["flash"] for row in combined) == 1
        assert max(row["cpu"] for row in combined) == 99


def test_heartbeat_peaks_within_a_minute(site, monkeypatch):
    from datetime import UTC, datetime, timedelta

    client, _, device = site
    start = datetime.now(UTC).replace(second=0, microsecond=0) - timedelta(minutes=1)
    for offset, cpu in [(1, 99), (31, 4)]:
        monkeypatch.setattr("backend.api.routers._now", lambda: start + timedelta(seconds=offset))
        assert client.post(
            "/api/routers/heartbeat", headers=device, json={"uuid": UUID, "metrics": {"cpu": cpu}}
        ).is_success
    assert [r["cpu"] for r in client.get(BASE + "/metrics?hours=24", headers=ADMIN).json()] == [
        99,
        4,
    ]
    assert client.get(BASE, headers=ADMIN).json()["metrics"]["cpu"] == 4


def test_expired_session_hidden_before_cleanup(site):
    client, state, _ = site
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
          (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
          VALUES (1,'2020-01-01T00:00:00+00:00','2020-01-01T01:00:00+00:00','active','test',31011,31012,31013)""")
    assert client.get("/api/sessions/active", headers=ADMIN).json() == []


def test_degraded_report_in_inventory_and_history(site, monkeypatch):
    from backend.services.availability import monitor

    client, state, device = site
    manager = state.session_manager
    monkeypatch.setattr(manager, "tunnel_is_listening", lambda port: False)
    monitor(manager)
    assert client.get(BASE, headers=ADMIN).json()["tunnel_diag"] is None
    report = {"phase": "running", "port": 22001, "reason": "forward", "attempts": 2, "restarts": 1}

    def send(**data):
        return client.post("/api/routers/heartbeat", headers=device, json={"uuid": UUID, **data})

    assert send(tunnel_diag=report, metrics={"cpu": 4}).json()["tunnel_connected"] is False
    monitor(manager)
    row = client.get(BASE, headers=ADMIN).json()
    assert (
        row["tunnel_diag"] == report and row["status"] == "degraded" and row["metrics"]["cpu"] == 4
    )
    assert send(tunnel_diag=dict(report, reason="arbitrary raw log")).status_code == 422
    monkeypatch.setattr(manager, "tunnel_is_listening", lambda port: True)
    assert send().is_success
    monitor(manager)
    assert client.get(BASE, headers=ADMIN).json()["tunnel_diag"] is None
    rows = client.get(BASE + "/availability", headers=ADMIN).json()
    assert rows[0]["status"] == "online" and rows[1]["status"] == "degraded"
    assert rows[1]["tunnel_diag"] == report


def test_journal_filters_snapshot_and_context(site):
    from backend.event_log import record_events

    client, state, _ = site
    url = "/api/logs/search"
    assert client.get(url).status_code == 403
    assert client.get(url, headers=ADMIN, params={"start": 200, "end": 100}).status_code == 422
    with state.database.connect() as db:
        db.execute("UPDATE routers SET name='Офис Роутер' WHERE uuid=?", (UUID,))
    record_events(
        state.database,
        [
            ("info", "web_terminal", "session_id=123, opened", UUID),
            ("warning", "web_terminal", "session_id=12, 100% done", UUID),
            ("error", "web_terminal", "session_id=12, TIMEOUT", UUID),
            ("error", "web_terminal", "session_id=12, retry", SECOND_UUID),
            ("info", "backup", "server", None),
        ],
    )

    def search(**params):
        response = client.get(url, headers=ADMIN, params=params)
        assert response.status_code == 200, response.text
        return response.json()

    params = {"device": UUID, "category": "web_terminal"}
    first = search(**params, limit=1, level="issues")
    assert first["counts"] == {"INFO": 1, "ERROR": 1, "WARNING": 1} and first["total"] == 2
    assert first["items"][0]["level"] == "ERROR"
    assert search(**params, session=12)["total"] == 2
    assert search(**params, q="офис")["total"] == 3
    assert search(q="100%")["total"] == 1
    assert search(q="timeout")["total"] == 1
    assert search(device="system")["total"] == 1
    assert search(end=100)["total"] == 0
    snap = first["snapshot"]
    record_events(state.database, [("info", "web_terminal", "new", UUID)])
    assert search(**params, after=snap) == {"new": 1}
    assert search(**params, after=snap, level="issues") == {"new": 0}
    next_page = search(**params, limit=1, offset=1, snapshot=snap)
    assert next_page["items"][0]["level"] == "WARNING"
    selected = first["items"][0]["id"]
    focused = search(**params, order="asc", limit=1, focus=selected)
    assert focused["offset"] == 2 and focused["items"][0]["id"] == selected
    assert search(q=f"#{selected}")["total"] == 1


def test_journal_distinguishes_ssh_errors_from_repeat_attempts(site, monkeypatch):
    from backend.services.availability import monitor

    client, state, device = site
    manager = state.session_manager
    monkeypatch.setattr(manager, "tunnel_is_listening", lambda port: False)
    for i, reason in enumerate(["forward", "forward", "timeout"], 1):
        report = {"phase": "running", "port": 22001, "reason": reason, "attempts": i, "restarts": 0}
        assert client.post(
            "/api/routers/heartbeat", headers=device, json={"uuid": UUID, "tunnel_diag": report}
        ).is_success
        monitor(manager)
    rows = client.get("/api/logs/search?category=ssh_tunnel", headers=ADMIN).json()
    assert rows["total"] == 2
    assert "reason=timeout" in rows["items"][0]["message"]
    assert client.get("/api/logs/search?cause=forward", headers=ADMIN).json()["total"] == 1


def test_session_paging_filters_and_scope(site):
    client, state, _ = site
    url = "/api/sessions"
    insert = """INSERT INTO support_sessions
        (router_id,started_at,expires_at,ended_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
        VALUES (?, '2026-01-01T10:00:00+00:00', '2099-01-01T11:00:00+00:00', ?, ?, 'test',31011,31012,31013)"""
    end = "2026-01-01T11:00:00+00:00"
    with state.database.connect() as db:
        db.execute("UPDATE routers SET name='Офис' WHERE id=1")
        db.executemany(
            insert,
            [(1 if i < 15 else 2, end, "failed" if i % 5 == 0 else "stopped") for i in range(125)],
        )
        db.execute(insert, (2, None, "active"))

    def history(page=1, **params):
        res = client.get(url, params={"page": page, **params}, headers=ADMIN)
        assert res.is_success, res.text
        return res.json()

    assert len(client.get(url, headers=ADMIN).json()) == 100
    first = history()
    assert first["total"] == 125 and first["pages"] == 13 and first["active"][0]["id"] == 126
    assert [r["id"] for r in first["items"]] == list(range(125, 115, -1))
    assert history(999)["page"] == 13 and len(history(13)["items"]) == 5
    assert history(q="офис")["total"] == 15
    assert history(q="#12")["items"][0]["id"] == 12
    assert history(status="failed")["total"] == 25
    assert history(status="stopped", size=20)["pages"] == 5
    assert history(q="missing")["items"] == []
    assert client.get(url + "?page=1&size=100", headers=ADMIN).status_code == 422
    with state.database.connect() as db:
        db.execute(insert, (2, end, "stopped"))
    assert history(2, snapshot=first["snapshot"])["items"][0]["id"] == 115
    assert history()["total"] == 126
    user = client.post(
        "/api/accounts",
        headers=ADMIN,
        json={"name": "reader", "role": "observer", "scope": UUID, "hours": 1},
    ).json()
    headers = {"Authorization": "Bearer " + user["token"], "X-OTP": pyotp.TOTP(user["otp"]).now()}
    assert client.post("/api/auth/login", headers=headers).is_success
    scoped = client.get(url + "?page=2").json()
    assert scoped["total"] == 15 and scoped["active"] == []
    assert len(scoped["items"]) == 5 and all(s["uuid"] == UUID for s in scoped["items"])


def test_quick_customer_form_and_device_assignment(site):
    client, _, _ = site

    def save(**fields):
        return client.post("/api/clients", headers=ADMIN, json=fields)

    assert save(name="  ").status_code == 422
    cid = save(name="  Магазин  ").json()["id"]
    assert client.get("/api/clients", headers=ADMIN).json()[0]["name"] == "Магазин"
    assert save(id=cid, name="Магазин", routers=[UUID, SECOND_UUID]).is_success
    assert save(id=cid, name="Магазин", contact="Новый контакт").is_success
    assert all(r["client_id"] == cid for r in client.get("/api/routers", headers=ADMIN).json())
    assert save(name="Другой", routers=[UUID]).status_code == 409
    conflict = save(id=cid, name="Старые данные", expected_routers=[UUID], routers=[])
    assert conflict.status_code == 409
    assert client.get("/api/clients", headers=ADMIN).json()[0]["name"] == "Магазин"
    assert all(r["client_id"] == cid for r in client.get("/api/routers", headers=ADMIN).json())
    assert save(id=cid, name="Магазин", expected_routers=[SECOND_UUID, UUID], routers=[]).is_success
    assert all(r["client_id"] is None for r in client.get("/api/routers", headers=ADMIN).json())


def test_click_wakes_agent_queue(site, monkeypatch):
    from threading import Event

    client, state, _ = site
    monkeypatch.delenv("ROUTER_SUPPORT_RELEASE_KEY", raising=False)
    assert rollout.public_key()
    monkeypatch.setenv("ROUTER_SUPPORT_RELEASE_KEY", "bad")
    assert rollout.public_key() is None
    monkeypatch.delenv("ROUTER_SUPPORT_RELEASE_KEY")
    tag = "v2099.1.1.1"
    state.releases.latest = select_releases([{"tag_name": tag}])
    called = Event()

    def artifact(version):
        assert version == tag
        called.set()
        return b"fixture"

    monkeypatch.setattr(rollout, "artifact", artifact)
    monkeypatch.setattr(rollout, "snapshot", lambda *a, **kw: 1)
    monkeypatch.setattr(rollout, "remote", lambda *a, **kw: b"")
    payload = {"routers": [UUID], "tag": tag}
    assert client.post("/api/updates/jobs", headers=ADMIN, json=payload).json()["count"] == 1
    assert called.wait(timeout=2)
    assert client.post("/api/updates/jobs", headers=ADMIN, json=payload).json()["count"] == 0


def test_server_update_guards(site, monkeypatch):
    from backend.services import server_update

    client, state, _ = site
    tag = "server-2099.1.1.1"
    state.releases.latest = select_releases([{"tag_name": tag}])
    calls = []

    def launch(version):
        calls.append(version)
        return {"tag": version, "status": "checking"}

    monkeypatch.setattr(server_update, "start", launch)

    def submit(**data):
        return client.post("/api/updates/server", headers=ADMIN, json=data)

    assert submit(tag=tag, command="extra").status_code == 422
    assert submit(tag="v2099.1.1.1").status_code == 409
    state.releases.error = "unavailable"
    assert submit(tag=tag).status_code == 409
    state.releases.error = None
    with state.database.connect() as db:
        db.execute("""INSERT INTO support_sessions
          (router_id,started_at,expires_at,status,token_digest,web_port,v2raya_port,nfqws2_port)
          VALUES (1,'2026-01-01T00:00:00+00:00','2099-01-01T01:00:00+00:00','active','test',31011,31012,31013)""")
    assert submit(tag=tag).status_code == 409
    with state.database.connect() as db:
        db.execute("UPDATE support_sessions SET status='stopped'")
        db.execute("INSERT INTO releases_queue(router_id,status) VALUES(1,'verifying')")
    assert submit(tag=tag).status_code == 409
    with state.database.connect() as db:
        db.execute("UPDATE releases_queue SET status='queued'")
    assert submit(tag=tag).status_code == 202
    monkeypatch.setattr(server_update, "running", lambda: True)
    assert submit(tag=tag).status_code == 409
    assert calls == [tag]
