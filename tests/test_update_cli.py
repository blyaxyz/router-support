import io
import os
import subprocess
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from backend import __version__, update_cli
from backend.services.releases import Release

AGENT = Path("openwrt-agent/files/router-support")


def test_server_commands(tmp_path, monkeypatch, capsys):
    config = tmp_path / "backend.env"
    config.write_text("ROUTER_SUPPORT_CHANNEL=beta\n")
    monkeypatch.setattr(update_cli, "CONFIG", config)
    monkeypatch.setattr(os, "geteuid", lambda: 0)
    monkeypatch.setenv("ROUTER_SUPPORT_CHANNEL", "stable")
    calls = []
    latest = "2099.1.1.1"

    async def releases():
        assert os.environ["ROUTER_SUPPORT_CHANNEL"] == "beta"
        return {"server": Release(latest, "server-" + latest)}

    monkeypatch.setattr(update_cli, "fetch_releases", releases)
    monkeypatch.setattr(subprocess, "call", lambda cmd: calls.append(cmd) or 0)
    assert update_cli.main(["version"]) == 0
    assert capsys.readouterr().out.strip() == __version__
    assert update_cli.main(["check"]) == 0
    monkeypatch.setattr("sys.stdin", io.StringIO("n\nда\n"))
    assert update_cli.main([]) == 0
    assert not calls
    assert update_cli.main([]) == 0
    assert update_cli.main(["update"]) == 0
    latest = __version__
    assert update_cli.main(["update"]) == 0
    assert calls == [["/bin/bash", str(update_cli.UPDATER), "server-2099.1.1.1"]] * 2


def executable(path, body):
    path.write_text("#!/bin/sh\nset -eu\n" + body)
    path.chmod(0o755)


@pytest.fixture
def client(tmp_path):
    key = Ed25519PrivateKey.generate()
    pub = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    target = tmp_path / "router-support"
    service = tmp_path / "service"
    executable(service, '# router-support.previous\necho "$1" > "$dir/service-action"\n')
    cmd = tmp_path / "routersupport-client"
    cmd.symlink_to(target)
    source = AGENT.read_text().replace("/usr/sbin/router-support", str(target))
    source = source.replace("/etc/init.d/router-support", str(service))
    source = source.replace("/tmp/routersupport-client.", str(tmp_path / "work."))
    source = source.replace(
        "MCowBQYDK2VwAyEANoqUHHKZm1ZXtQ4HD0NVRMMcEbvQSV2WRVV2/UsbdGg=", pub.decode().splitlines()[1]
    )
    target.write_text(source)
    target.chmod(0o755)
    executable(tmp_path / "id", "echo 0")
    executable(
        tmp_path / "jsonfilter",
        """
case "$4" in
    '@[*].prerelease') cat "$dir/flags" ;;
    '@[*].tag_name') cat "$dir/tags" ;;
    *) exit 2 ;;
esac
""",
    )
    executable(
        tmp_path / "curl",
        """
case "$6" in
    *releases[?]*) touch "$8" ;;
    */openwrt-agent-2099.1.1.10/router-support.sig) cp "$dir/sig" "$8" ;;
    */openwrt-agent-2099.1.1.10/router-support) cp "$dir/new" "$8" ;;
    *) exit 2 ;;
esac
""",
    )
    (tmp_path / "flags").write_text("false\ntrue\nfalse\nfalse\n")
    (tmp_path / "tags").write_text(
        "server-2099.2.1.1\nv2099.2.1.2\nopenwrt-agent-2099.1.1.10\nv2099.1.1.9\n"
    )
    executable(tmp_path / "new", 'AGENT_VERSION="2099.1.1.10"\necho "$*" > "$dir/verified"\n')
    body = (tmp_path / "new").read_bytes()
    (tmp_path / "sig").write_bytes(key.sign(b"openwrt-agent-2099.1.1.10\n" + body))

    def run(*args, answer=""):
        env = dict(os.environ, PATH=f"{tmp_path}:{os.environ['PATH']}", dir=str(tmp_path))
        return subprocess.run([cmd, *args], input=answer, text=True, capture_output=True, env=env)

    return run


def test_client_release_and_confirmation(tmp_path, client):
    assert (
        client("version").stdout.strip()
        == subprocess.check_output(["sh", str(AGENT), "version"], text=True).strip()
    )
    assert "openwrt-agent-2099.1.1.10" in client("check").stdout
    assert client(answer="n\n").returncode == 0
    assert not (tmp_path / "service-action").exists()
    result = client(answer="y\n")
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "service-action").read_text().strip() == "restart"
    assert (tmp_path / "verified").read_text().strip() == "verify 15"
    assert (tmp_path / "router-support.previous").is_file()
    assert not list(tmp_path.glob("work.*"))


def test_client_invalid_signature_and_old_release(tmp_path, client):
    (tmp_path / "sig").write_bytes(bytes(64))
    assert client("update").returncode != 0
    assert not (tmp_path / "router-support.previous").exists()
    assert not (tmp_path / "service-action").exists()
    (tmp_path / "tags").write_text("v2020.1.1.1\n")
    (tmp_path / "flags").write_text("false\n")
    assert "не требуется" in client("update").stdout
    assert not list(tmp_path.glob("work.*"))
