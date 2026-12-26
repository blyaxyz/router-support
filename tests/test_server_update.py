import socket
import subprocess
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest

from backend.services import server_update as installer
from backend.services.releases import select_releases


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setattr(installer, "STATE", tmp_path / "job.json")
    monkeypatch.setattr(installer, "LOCK", tmp_path / "lock")
    tag = "server-2099.1.1.1"

    async def fetch():
        return select_releases([{"tag_name": tag}])

    monkeypatch.setattr(installer, "fetch_releases", fetch)
    return tag


@pytest.mark.parametrize("outcome", ["ok", "failed", "wrong_version", "changed"])
def test_worker(service, monkeypatch, outcome):
    calls = []

    def run(args, check, stdin):
        assert stdin == subprocess.DEVNULL
        assert check and installer.running()
        assert installer.status()["status"] == "installing"
        calls.append(args)
        if outcome == "failed":
            raise subprocess.CalledProcessError(1, args)

    def health(url, **kwargs):
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            json={"version": "2099.1.1.1" if outcome == "ok" else "2025.1.1.1"},
        )

    monkeypatch.setattr(installer.subprocess, "run", run)
    monkeypatch.setattr(installer.httpx, "get", health)
    tag = service if outcome != "changed" else "server-2098.1.1.1"
    client, worker = socket.socketpair()
    with client, worker, ThreadPoolExecutor(1) as pool:
        future = pool.submit(installer.install, worker)
        client.sendall(tag.encode())
        client.shutdown(socket.SHUT_WR)
        assert client.recv(64) == b"accepted\n"
        if outcome == "failed":
            with pytest.raises(subprocess.CalledProcessError):
                future.result()
        else:
            future.result()
    assert not installer.running()
    assert installer.status()["status"] == ("done" if outcome == "ok" else "failed")
    assert calls == ([] if outcome == "changed" else [["/bin/bash", installer.UPDATER, tag]])


@pytest.mark.parametrize("tag", ["openwrt-agent-2099.1.1.1", "v2001.1.1.1", "bad"])
def test_reject_wrong_tag(service, tag):
    client, worker = socket.socketpair()
    with client, worker:
        client.sendall(tag.encode())
        client.shutdown(socket.SHUT_WR)
        installer.install(worker)
        assert client.recv(64) == b"invalid\n"
        assert installer.status() is None


def test_panel_to_installer_socket(service, monkeypatch):
    from pathlib import Path
    from tempfile import TemporaryDirectory
    from threading import Event

    finish = Event()

    async def changed():
        assert finish.wait(5)
        return {}

    monkeypatch.setattr(installer, "fetch_releases", changed)
    with TemporaryDirectory(dir="/tmp") as directory, socket.socket(socket.AF_UNIX) as listener:
        monkeypatch.setattr(installer, "SOCKET", Path(directory) / "update.sock")
        listener.bind(str(installer.SOCKET))
        listener.listen()
        listener.settimeout(4)

        def accept():
            conn, _ = listener.accept()
            with conn:
                installer.install(conn)

        with ThreadPoolExecutor(1) as pool:
            result = pool.submit(accept)
            try:
                assert installer.start(service)["status"] == "checking"
                assert installer.running()
            finally:
                finish.set()
            result.result()
        assert installer.status()["status"] == "failed"
