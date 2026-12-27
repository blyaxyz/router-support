import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from backend.api import transfers
from backend.main import create_app
from backend.services.availability import monitor
from test_api import UUID, settings

AUTH = {"Authorization": "Bearer engineer-test-token"}
BINARY = {**AUTH, "Content-Type": "application/octet-stream"}
BASE = f"/api/routers/{UUID}"
UPLOAD = BASE + "/scp?filename=config.txt"


@pytest.fixture
def panel(tmp_path, monkeypatch):
    app = create_app(settings(tmp_path))
    manager = app.state.session_manager
    monkeypatch.setattr(manager, "tunnel_is_listening", lambda port: True)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        now = datetime.now(UTC)
        with manager.database.connect() as db:
            db.execute(
                """INSERT INTO routers(uuid,name,ssh_port,public_key,router_ssh_host_key,
                   token_digest,created_at,last_seen) VALUES (?,'test',22001,'pub',
                   'ssh-ed25519 test','digest',?,?)""",
                (UUID, now.isoformat(), now.isoformat()),
            )
            db.execute(
                """INSERT INTO support_sessions(router_id,started_at,expires_at,status,
                   token_digest,web_port,v2raya_port,nfqws2_port)
                   VALUES (1,?,?,'active','test',31011,31012,31013)""",
                (now.isoformat(), (now + timedelta(hours=1)).isoformat()),
            )
        yield client, manager


def test_terminal_ssh_pty_newlines(panel, monkeypatch):
    client, manager = panel
    # Model SSH copying the client's terminal attributes to the remote PTY.
    shell = r"""
import os, pty, termios
master, slave = pty.openpty()
termios.tcsetattr(slave, termios.TCSANOW, termios.tcgetattr(0))
for _ in range(3):
    assert os.read(0, 1) == b"\r"
    os.write(slave, b"\nroot@RouteRich:~# ")
    os.write(1, os.read(master, 128))
"""
    monkeypatch.setattr(manager, "terminal_spec", lambda uuid: (1, [sys.executable, "-c", shell]))
    ticket = client.post(BASE + "/terminal/ticket", headers=AUTH).json()["ticket"]
    with client.websocket_connect("/api/terminal/" + ticket) as ws:
        for _ in range(3):
            ws.send_text("\r")
            assert ws.receive_text() == "\r\nroot@RouteRich:~# "
        assert ws.receive()["type"] == "websocket.close"


def test_terminal_survives_text_paste_and_binary_frames(panel, monkeypatch):
    client, manager = panel
    monkeypatch.setattr(manager, "terminal_spec", lambda uuid: (1, ["/bin/cat"]))
    ticket = client.post(BASE + "/terminal/ticket", headers=AUTH).json()["ticket"]
    with client.websocket_connect("/api/terminal/" + ticket) as ws:
        for text in ("a", "привет", "\r", "line 1\nline 2", "\x03"):
            ws.send_text(text)
            assert ws.receive_text() == text
        ws.send_bytes(b"ok")
        assert ws.receive_text() == "ok"
        assert client.post("/api/sessions/1/stop", headers=AUTH).is_success
        assert ws.receive()["type"] == "websocket.close"
    assert not manager.children


def test_monitor_history_survives_restart_and_skips_duplicate_states(panel, monkeypatch):
    client, manager = panel
    monitor(manager)
    manager.database.initialize()
    monitor(manager)
    monkeypatch.setattr(manager, "tunnel_is_listening", lambda port: False)
    monitor(manager)
    with manager.database.connect() as db:
        db.execute("UPDATE routers SET last_seen='2000-01-01T00:00:00+00:00'")
    monitor(manager)
    url = BASE + "/availability"
    assert client.get(url).status_code == 403
    rows = client.get(url, headers=AUTH).json()
    assert [row["status"] for row in rows] == ["offline", "degraded", "online"]
    assert client.get(BASE, headers=AUTH).json()["status_since"]


@pytest.mark.parametrize("mode,errors,legacy,status", [
    ("auto", [b""], [False], 200),
    ("legacy", [b""], [True], 200),
    ("auto", [b"subsystem request failed on channel 0", b""], [False, True], 200),
    ("auto", [b"Permission denied"], [False], 502),
    ("standard", [b"subsystem request failed"], [False], 502),
])
def test_scp_modes(panel, monkeypatch, mode, errors, legacy, status):
    client, manager = panel
    calls = []
    paths = []

    def launch(command, **kwargs):
        assert command[0] == "scp"
        assert command[command.index("-P") + 1] == "22001"
        assert "StrictHostKeyChecking=yes" in command
        assert command[-1].startswith("root@127.0.0.1:/tmp/support-")
        assert command[-1].endswith("-config.txt")
        paths.append(Path(command[-2]))
        assert paths[-1].read_bytes() == b"data"
        calls.append("-O" in command)
        error = errors.pop(0)
        child = Mock(returncode=1 if error else 0)
        child.communicate.return_value = (None, error)
        child.poll.return_value = child.returncode
        return child

    monkeypatch.setattr(transfers, "files", lambda *_: {"free": 2**25})
    monkeypatch.setattr(transfers.subprocess, "Popen", launch)
    result = client.post(UPLOAD + "&mode=" + mode, headers=BINARY, content=b"data")
    assert result.status_code == status
    assert calls == legacy
    assert all(not path.exists() for path in paths)
    assert not manager.children
    if status == 200:
        assert result.json()["method"] == ("scp -O" if legacy[-1] else "scp")


def test_upload_requires_authorization_active_session_and_valid_file(panel, monkeypatch):
    client, manager = panel
    monkeypatch.setattr(transfers, "MAX_BYTES", 3)
    assert client.post(UPLOAD, content=b"x").status_code == 403
    assert client.post(UPLOAD, headers=AUTH, content=b"x").status_code == 415
    for name in ("../file", "file name", "-option", "dir/file"):
        assert client.post(BASE + "/scp", params={"filename": name},
                           headers=BINARY, content=b"x").status_code == 422
    assert client.post(UPLOAD, headers=BINARY, content=b"abcd").status_code == 413
    assert client.post(UPLOAD, headers=BINARY, content=b"").status_code == 400
    manager.stop(1)
    assert client.post(UPLOAD, headers=BINARY, content=b"x").status_code == 409


def test_scp_size_limit_and_tmp_reserve(panel, monkeypatch):
    client, _ = panel
    mib = 1024 * 1024
    limit = 64 * mib
    assert transfers.MAX_BYTES == limit
    space = {"free": limit + mib}
    monkeypatch.setattr(transfers, "files", lambda *_: space)
    copied = []

    def copy(manager, uuid, session, source, target, mode, job=None):
        copied.append(source.stat().st_size)
        return "scp"

    monkeypatch.setattr(transfers, "copy_file", copy)
    assert client.post(UPLOAD, headers=BINARY, content=bytes(limit)).json()["bytes"] == limit
    assert client.post(UPLOAD, headers=BINARY, content=bytes(limit + 1)).status_code == 413
    space["free"] -= 1
    assert client.post(UPLOAD, headers=BINARY, content=bytes(limit)).status_code == 413
    assert copied == [limit]


@pytest.mark.parametrize("mode", ["standard", "legacy", "auto"])
def test_native_scp_bytes(panel, monkeypatch, tmp_path, mode):
    """Run real SCP protocols with a local transport stub instead of a network."""
    import shutil

    scp = shutil.which("scp")
    sftp = next((path for path in ("/usr/libexec/sftp-server",
                 "/usr/lib/openssh/sftp-server") if Path(path).exists()), None)
    if not scp or (mode == "standard" and not sftp):
        pytest.skip("OpenSSH client or SFTP server is unavailable")
    client, manager = panel
    destination = tmp_path / "received"
    transport = tmp_path / "local-transport"
    # Restrict the test receiver to the fixture directory. Never evaluate SSH arguments.
    transport.write_text(
        '#!/bin/sh\n'
        'for last do :; done\n'
        'case "$last" in\n'
        '  sftp)\n'
        + (f'    exec "{sftp}"\n' if mode == "standard" else
           '    echo "subsystem request failed" >&2; exit 1\n')
        + f'    ;;\n  "scp "* ) exec "{scp}" -t "{destination}" ;;\n'
        '  *) exit 2 ;;\nesac\n'
    )
    transport.chmod(0o700)
    original = manager.access_spec

    def local_spec(uuid, **kwargs):
        session_id, command = original(uuid, **kwargs)
        return session_id, [*command, "-S", str(transport)]

    monkeypatch.setattr(manager, "access_spec", local_spec)
    source = tmp_path / "source"
    source.write_bytes(bytes(range(256)) * 1024)
    method = transfers.copy_file(manager, UUID, 1, source, str(destination), mode)
    assert method == ("scp" if mode == "standard" else "scp -O")
    assert destination.read_bytes() == source.read_bytes()
