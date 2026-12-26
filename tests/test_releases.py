import asyncio
import subprocess
from dataclasses import replace
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

from backend import __version__
from backend.main import create_app
from backend.services import releases
from backend.services.releases import ReleaseChecker, select_releases
from test_api import PUBLIC_KEY, UUID, settings

AUTH = {"Authorization": "Bearer engineer-test-token"}
AGENT = Path(__file__).resolve().parents[1] / "openwrt-agent/files/router-support"


def test_release_channels_and_order():
    latest = select_releases([
        {"tag_name": "openwrt-agent-2026.11.24.2"},
        {"tag_name": "v2026.12.26.9"},
        {"tag_name": "server-2026.12.26.10"},
        {"tag_name": "v2027.1.1.1", "draft": True},
        {"tag_name": "openwrt-agent-2027.1.1.1", "prerelease": True},
        {"tag_name": "v2027.1.1.1-rc1"},
        {"tag_name": "v2027.1.1.1;invalid"},
        {"tag_name": "main"},
    ])
    assert latest["server"].version == "2026.12.26.10"
    assert latest["agent"].version == "2026.12.26.9"
    assert latest["server"].newer_than("2026.12.26.9")
    assert not latest["agent"].newer_than("2026.12.26.10")
    assert not latest["agent"].newer_than("")
    assert not latest["agent"].newer_than("2026.12.26.9")
    assert "REPO_REF=server-2026.12.26.10" in latest["server"].public("server")["command"]
    command = latest["agent"].public("agent")["command"]
    assert command.count("/refs/tags/v2026.12.26.9") == 2
    assert "main" not in command


def test_periodic_check_and_retry(monkeypatch):
    async def scenario():
        checker = ReleaseChecker(6)
        clock = [0]
        delays = []
        calls = []

        async def feed():
            calls.append(1)
            if len(calls) == 2:
                raise httpx.ReadTimeout("test")
            return select_releases([{"tag_name": "v2027.1.1.1"}])

        async def sleep(seconds):
            delays.append(seconds)
            clock[0] += seconds
            if len(delays) == 2:
                assert checker.error and checker.agent.version == "2027.1.1.1"
            if len(delays) == 3:
                raise asyncio.CancelledError

        from types import SimpleNamespace
        monkeypatch.setattr(releases, "fetch_releases", feed)
        monkeypatch.setattr(releases, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        monkeypatch.setattr(checker, "wait_for_next_check", sleep)
        try:
            await checker.run()
        except asyncio.CancelledError:
            pass
        assert delays == [21600, 900, 21600]
        assert not checker.error

    asyncio.run(scenario())


def test_server_agent_updates_and_backward_compatibility(tmp_path, monkeypatch):
    calls = []

    async def feed():
        calls.append(1)
        return select_releases([{"tag_name": "v2099.1.1.1"}])

    monkeypatch.setattr(releases, "fetch_releases", feed)
    (tmp_path / "support_key.pub").write_text(PUBLIC_KEY)
    app = create_app(replace(settings(tmp_path), release_interval_hours=0))
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert client.get("/api/updates").status_code == 403
        assert client.post("/api/updates/check").status_code == 403
        assert client.get("/updates.js").status_code == 403
        assert not calls
        for _ in range(2):
            info = client.post("/api/updates/check", headers=AUTH).json()
            assert info["server_update"] and info["installed"] == __version__
        assert len(calls) == 1
        result = client.post(
            "/api/routers/register",
            headers={"Authorization": "Bearer bootstrap-test-token"},
            json={"uuid": UUID, "hostname": "test", "public_key": PUBLIC_KEY,
                  "agent_version": "2026.12.26.1"},
        )
        device = {"Authorization": "Bearer " + result.json()["device_token"]}
        assert client.get("/api/routers", headers=AUTH).json()[0]["agent_update"] == "2099.1.1.1"
        for version, offer in [("2026.12.26.1", "2099.1.1.1"), ("2099.1.1.1", ""), (None, "")]:
            body = {"uuid": UUID}
            if version:
                body["agent_version"] = version
            response = client.post("/api/routers/heartbeat", headers=device, json=body)
            assert response.json()["agent_update"] == offer
            row = client.get("/api/routers/" + UUID, headers=AUTH).json()
            assert row["agent_version"] == (version or "")
            assert row["agent_update"] == offer
        assert len(calls) == 1


def test_agent_notifications_do_not_repeat():
    installed = subprocess.check_output(["sh", str(AGENT), "version"], text=True).strip()
    assert releases.number(installed)
    source = AGENT.read_text()
    helper = source[source.index("notify_update() {"):source.index("\nheartbeat() {")]
    script = f"""
set -eu
AGENT_VERSION='{installed}'
NOTIFIED_VERSION=''
json_get() {{ echo "$1"; }}
log() {{ echo "$*"; }}
{helper}
notify_update ''
notify_update "$AGENT_VERSION"
notify_update '2099.1.1.1'
notify_update '2099.1.1.1'
notify_update '2099.1.1.2'
"""
    result = subprocess.check_output(["sh", "-c", script], text=True)
    assert result.count("Agent update available") == 2
