import hashlib
import io
import json
import tarfile
import time
from dataclasses import replace
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from test_api import PUBLIC_KEY, UUID, settings

from backend import access, migration as m
from backend.database import Database
from backend.main import create_app

ADMIN = {"Authorization": "Bearer engineer-test-token"}
HEART = "/api/routers/heartbeat"


@pytest.fixture
def pair(tmp_path, monkeypatch):
    conf = tmp_path / "conf"
    src = tmp_path / "source"
    dest = tmp_path / "data"
    for folder in (conf, src, src / "data", dest):
        folder.mkdir()
    for name, value in dict(
        ROOT=tmp_path,
        CONF=conf,
        DATA=dest,
        run=lambda *args: None,
        backup=lambda: None,
        health=lambda *a, **kw: None,
    ).items():
        monkeypatch.setattr(m, name, value)
    monkeypatch.setattr(access, "MIGRATION_PAUSE", conf / m.PAUSE)
    monkeypatch.setattr(m.shutil, "chown", lambda *a, **kw: None)
    key = (
        Ed25519PrivateKey.generate()
        .public_key()
        .public_bytes(Encoding.OpenSSH, PublicFormat.OpenSSH)
        .decode()
    )
    env = dict(
        PUBLIC_DOMAIN="new.example.com",
        SSH_HOST="192.0.2.1",
        SSH_HOST_KEY=key,
        SSH_PORT="2222",
        SSH_USER="router-tunnel",
        DB=str(dest / m.DB),
        SUPPORT_KEY=str(dest / "support_key"),
        SUPPORT_PUBLIC_KEY=str(dest / "support_key.pub"),
        AUTHORIZED_KEYS=str(dest / "authorized_keys"),
        PORT_START="22001",
        PORT_END="22999",
        TOKEN_PEPPER="destination",
    )
    m.write(conf / m.ENV, m.replace_config("", env))
    Database(dest / m.DB).initialize()
    (dest / "support_key").write_text("destination")
    (dest / "support_key.pub").write_text(PUBLIC_KEY)
    ticket = dict(
        version=m.__version__, id="a" * 48, expires=int(time.time()) + 3600, **m.endpoint(env)
    )
    m.write(conf / m.OFFER, m.encode(ticket).encode())
    (src / "manifest").write_text("format=1\n")
    (src / "data" / "support_key").write_text("original")
    (src / "data" / "support_key.pub").write_text(PUBLIC_KEY)
    opts = replace(settings(src / "data"), database_path=src / "data" / m.DB)
    m.write(
        src / m.ENV,
        m.replace_config(
            "",
            dict(
                BOOTSTRAP_TOKEN=opts.bootstrap_token,
                ENGINEER_TOKEN=opts.engineer_token,
                TOKEN_PEPPER=opts.device_token_pepper,
                PUBLIC_DOMAIN="old.example.com",
            ),
        ),
    )
    with TestClient(create_app(opts)) as client:
        response = client.post(
            "/api/routers/register",
            headers={"Authorization": "Bearer " + opts.bootstrap_token},
            json=dict(uuid=UUID, hostname="router", public_key=PUBLIC_KEY, agent_protocol=2),
        )
        token = response.json()["device_token"]
    with Database(opts.database_path).connect() as db:
        db.execute("INSERT INTO clients(name) VALUES('Office')")
        db.execute("INSERT INTO logins(digest,expires) VALUES('session',123)")
    archive = tmp_path / "archive.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(src, arcname="router-support-migration")
    return SimpleNamespace(
        ticket=ticket, archive=archive, opts=opts, headers={"Authorization": "Bearer " + token}
    )


def receive(pair, commit=True, corrupt=False):
    data = pair.archive.read_bytes()
    header = dict(size=len(data), count=1, sha256=hashlib.sha256(data).hexdigest())
    stream = m.encode(pair.ticket).encode() + b"\n" + json.dumps(header).encode() + b"\n"
    stream += (data if not corrupt else bytes(len(data))) + (b"COMMIT\n" if commit else b"")
    out = io.BytesIO()
    m.receive(io.BytesIO(stream), out)
    return out.getvalue()


def test_import_and_arrivals(pair):
    assert receive(pair) == b"READY\nIMPORTED 1\nCOMMITTED\n"
    env = m.config(m.CONF / m.ENV)
    assert env["PUBLIC_DOMAIN"] == "new.example.com"
    assert env["TOKEN_PEPPER"] == pair.opts.device_token_pepper
    assert (m.DATA / "support_key").read_text() == "original"
    assert UUID in (m.DATA / "authorized_keys").read_text()
    with Database(m.DATA / m.DB).connect() as db:
        assert db.execute("SELECT name FROM clients").fetchone()[0] == "Office"
        assert not db.execute("SELECT * FROM logins").fetchall()
    with pytest.raises(m.MigrationError):
        receive(pair)
    with pytest.raises(m.MigrationError, match="пустым"):
        m.inspect_server(True)
    with TestClient(
        create_app(replace(settings(m.DATA), database_path=m.DATA / m.DB)),
        client=("127.0.0.1", 50000),
    ) as client:

        def arrived():
            return client.get("/api/migration", headers=ADMIN).json()["devices"][0]["received_at"]

        assert client.get("/api/migration").status_code == 403
        assert client.post(HEART, json=dict(uuid=UUID), headers=ADMIN).status_code == 401
        assert arrived() is None
        assert client.post(HEART, json=dict(uuid=UUID), headers=pair.headers).status_code == 200
        first = arrived()
        assert first
        client.post(HEART, json=dict(uuid=UUID), headers=pair.headers)
        assert arrived() == first


@pytest.mark.parametrize("corrupt", [False, True])
def test_restore_on_failure(pair, corrupt):
    with pytest.raises(m.MigrationError, match="сумма" if corrupt else "Подтверждение"):
        receive(pair, commit=False, corrupt=corrupt)
    assert (m.DATA / "support_key").read_text() == "destination"
    assert not (m.CONF / m.PAUSE).exists()
    assert m.check_offer(pair.ticket)["TOKEN_PEPPER"] == "destination"


def test_relay(pair):
    opts = replace(
        pair.opts,
        migration_relay=True,
        migration_server_url="https://new.example.com",
        migration_ssh_host=pair.ticket["host"],
        migration_ssh_port=2222,
        migration_ssh_host_key=pair.ticket["key"],
    )
    with TestClient(create_app(opts)) as client:
        assert client.post("/api/routers/register").status_code == 503
        assert client.get("/api/routers", headers=ADMIN).status_code == 503
        assert client.post(HEART, headers=ADMIN, json=dict(uuid=UUID)).status_code == 401
        m.write(m.CONF / m.PAUSE, b"receiving")
        assert client.post(HEART, headers=pair.headers, json=dict(uuid=UUID)).status_code == 503
        (m.CONF / m.PAUSE).unlink()
        result = client.post(
            HEART, headers=pair.headers, json=dict(uuid=UUID, hostname="changed")
        ).json()
        assert result["server_url"] == opts.migration_server_url
        assert result["ssh_host_key"] == pair.ticket["key"]
        with Database(opts.database_path).connect() as db:
            assert db.execute("SELECT name FROM routers").fetchone()[0] == "router"


def test_target(pair, tmp_path):
    known = tmp_path / "known"
    command = m.ssh_command(pair.ticket, "admin", known)
    assert "StrictHostKeyChecking=yes" in command
    assert known.read_text() == f"[192.0.2.1]:2222 {pair.ticket['key']}\n"
    with pytest.raises(m.MigrationError):
        m.decode(m.encode(dict(pair.ticket, expires=0)))
    m.cancel()
    with pytest.raises(m.MigrationError):
        receive(pair)


@pytest.mark.parametrize("phase", ["ready", "committed", "unknown"])
def test_lost_confirmation(pair, monkeypatch, phase):
    def health(url, expected=None, tries=1):
        if expected and expected != m.proof(pair.ticket, phase):
            raise m.MigrationError("unavailable")

    monkeypatch.setattr(m, "health", health)
    proc = SimpleNamespace(stdin=io.BytesIO(), stdout=io.BytesIO(b"IMPORTED 1\n"))
    with pytest.raises(m.MigrationError):
        m.transfer(proc, pair.archive, pair.ticket, 1)
    assert not (m.CONF / m.PAUSE).exists()
    phase_before = phase
    phase = "installed"
    proc.stdout.seek(0)
    with pytest.raises(m.MigrationError):
        m.transfer(proc, pair.archive, pair.ticket, 1)
    assert (m.CONF / m.PAUSE).exists()
    phase = phase_before
    if phase == "unknown":
        with pytest.raises(m.MigrationError):
            m.resolve()
        assert (m.CONF / m.PAUSE).exists()
    else:
        m.resolve()
        assert not (m.CONF / m.PAUSE).exists()
        assert (m.config(m.CONF / m.ENV).get("MIGRATION_RELAY") == "1") == (phase == "committed")


def test_send_through_process_pipes(pair, monkeypatch, tmp_path):
    import sys

    # Exercise the real duplex protocol without access to SSH, systemd or a live installation.
    receiver = """
from backend import migration as m
from pathlib import Path
import sys
m.ROOT = Path(sys.argv[1])
m.CONF = m.ROOT / 'conf'
m.DATA = m.ROOT / 'data'
m.shutil.chown = lambda *a, **kw: None
m.run = lambda *a: None
m.backup = lambda: None
m.health = lambda *a, **kw: None
m.receive(sys.stdin.buffer,sys.stdout.buffer)
"""
    target = m.CONF
    source = tmp_path / "source"
    data = source / "data"
    env = m.config(target / m.ENV)
    env.update(
        PUBLIC_DOMAIN="old.example.com",
        SSH_HOST_KEY="old",
        DB=str(data / m.DB),
        SUPPORT_KEY=str(data / "support_key"),
        SUPPORT_PUBLIC_KEY=str(data / "support_key.pub"),
        AUTHORIZED_KEYS=str(data / "authorized_keys"),
    )
    m.write(source / m.ENV, m.replace_config("", env))
    monkeypatch.setattr(m, "CONF", source)
    monkeypatch.setattr(m, "DATA", data)
    monkeypatch.setattr(
        m, "ssh_command", lambda *a: [sys.executable, "-c", receiver, str(tmp_path)]
    )
    commands = []

    def command(*args, **kwargs):
        commands.append(args[:2])
        return SimpleNamespace(stdout=str(pair.archive))

    monkeypatch.setattr(m, "run", command)

    def health(url, expected=None, tries=1):
        if expected:
            assert (target / m.MARKER).read_text() == expected

    m.write(target / m.MARKER, m.proof(pair.ticket, "ready").encode())
    monkeypatch.setattr(m, "health", health)
    answers = iter([m.encode(pair.ticket), "admin", pair.ticket["domain"]])
    monkeypatch.setattr("builtins.input", lambda prompt: next(answers))
    m.send()
    assert m.config(source / m.ENV)["MIGRATION_RELAY"] == "1"
    assert (target / m.MARKER).read_text() == m.proof(pair.ticket, "committed")
    assert commands[0] == ("systemctl", "stop") and commands[-1] == ("systemctl", "start")
    assert not (source / m.PAUSE).exists() and not (target / m.PAUSE).exists()
