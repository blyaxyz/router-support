from __future__ import annotations

import os
import signal
from ipaddress import IPv4Network
from pathlib import Path

from backend.config import Settings
from backend.database import Database
from backend.services.session_manager import SessionManager


def manager(tmp_path: Path) -> tuple[SessionManager, Settings]:
    configured = Settings(
        database_path=tmp_path / "orphan-test.db",
        bootstrap_token="bootstrap-test-token",
        engineer_token="engineer-test-token",
        device_token_pepper="test-pepper-not-for-production",
        ssh_host="support.example.com",
        ssh_host_key="ssh-ed25519 AAAATESTHOSTKEY",
        ssh_user="router-tunnel",
        ssh_port=2222,
        reverse_port_start=22001,
        reverse_port_end=22003,
        authorized_keys_file=tmp_path / "authorized_keys",
        support_private_key=tmp_path / "support_key",
        support_public_key=tmp_path / "support_key.pub",
        public_base_domain="support.example.test",
        support_session_seconds=3600,
        heartbeat_timeout_seconds=90,
        panel_allowed_networks=(IPv4Network("0.0.0.0/0"),),
        ip_lookup_url="",
    )
    database = Database(configured.database_path)
    database.initialize()
    session_manager = SessionManager(database, configured)
    session_manager.proc_dir = tmp_path / "proc"
    return session_manager, configured


def add_process(proc_dir: Path, pid: int, cmdline: list[str], ppid: int = 1) -> None:
    entry = proc_dir / str(pid)
    entry.mkdir(parents=True)
    (entry / "cmdline").write_bytes(("\0".join(cmdline) + "\0").encode())
    # /proc/<pid>/stat is "pid (comm) state ppid ..."; comm may hold spaces.
    (entry / "stat").write_text(f"{pid} (ssh) S {ppid} 0 0\n")


def collect_signals(monkeypatch) -> list[tuple[int, int]]:
    signals: list[tuple[int, int]] = []
    alive: set[int] = set()

    def fake_kill(pid, sig):
        signals.append((pid, sig))
        if sig == 0:
            if pid not in alive:
                raise ProcessLookupError(pid)
            return
        alive.discard(pid)

    monkeypatch.setattr(os, "kill", fake_kill)
    return signals


def test_reap_terminates_only_support_ssh_processes(tmp_path, monkeypatch):
    session_manager, configured = manager(tmp_path)
    proc_dir = session_manager.proc_dir
    proc_dir.mkdir()
    key = str(configured.support_private_key)
    add_process(
        proc_dir, 4242,
        ["ssh", "-N", "-T", "-i", key, "-o", "BatchMode=yes", "-p", "22001",
         "-L", "127.0.0.1:31001:127.0.0.1:80", "root@127.0.0.1"],
    )
    add_process(proc_dir, 4243, ["ssh", "-i", "/some/other/key", "root@127.0.0.1"])
    add_process(proc_dir, 4244, ["ssh", "-i", key, "root@10.0.0.5"])
    add_process(proc_dir, 4245, ["cat", "/proc/net/tcp"])
    add_process(proc_dir, 4246, ["sudo", "ssh", "-i", key, "root@127.0.0.1"])
    (proc_dir / "self").mkdir()
    signals = collect_signals(monkeypatch)

    reaped = session_manager.reap_orphan_support_processes()

    assert reaped == 1
    # Signal 0 is the liveness probe; real signals must hit only pid 4242.
    assert [entry for entry in signals if entry[1] != 0] == [(4242, signal.SIGTERM)]
    with session_manager.database.connect() as connection:
        events = [
            row["message"]
            for row in connection.execute("SELECT message FROM event_logs").fetchall()
        ]
    assert any("orphan support ssh process" in message for message in events)


def test_reap_escalates_to_sigkill_for_stubborn_processes(tmp_path, monkeypatch):
    session_manager, configured = manager(tmp_path)
    proc_dir = session_manager.proc_dir
    proc_dir.mkdir()
    add_process(
        proc_dir, 4300,
        ["ssh", "-N", "-T", "-i", str(configured.support_private_key), "root@127.0.0.1"],
    )
    signals: list[tuple[int, int]] = []
    monkeypatch.setattr(os, "kill", lambda pid, sig: signals.append((pid, sig)))
    monkeypatch.setattr(SessionManager, "_pid_alive", staticmethod(lambda pid: True))

    reaped = session_manager.reap_orphan_support_processes()

    assert reaped == 1
    assert (4300, signal.SIGTERM) in signals
    assert (4300, signal.SIGKILL) in signals


def test_reap_leaves_forwards_owned_by_a_live_api_instance(tmp_path, monkeypatch):
    """A second API instance must not break the first one's tunnels."""
    session_manager, configured = manager(tmp_path)
    proc_dir = session_manager.proc_dir
    proc_dir.mkdir()
    add_process(proc_dir, 1, ["/sbin/init"])
    add_process(proc_dir, 5000, ["uvicorn", "backend.main:app"])
    add_process(
        proc_dir, 5001,
        ["ssh", "-N", "-T", "-i", str(configured.support_private_key), "root@127.0.0.1"],
        ppid=5000,
    )
    signals = collect_signals(monkeypatch)

    assert session_manager.reap_orphan_support_processes() == 0
    assert [entry for entry in signals if entry[1] != 0] == []


def test_reap_skips_processes_whose_parent_cannot_be_read(tmp_path, monkeypatch):
    """Without a parent pid the process is not provably an orphan."""
    session_manager, configured = manager(tmp_path)
    proc_dir = session_manager.proc_dir
    proc_dir.mkdir()
    entry = proc_dir / "6000"
    entry.mkdir()
    (entry / "cmdline").write_bytes(
        ("\0".join(["ssh", "-i", str(configured.support_private_key), "root@127.0.0.1"])
         + "\0").encode()
    )
    signals = collect_signals(monkeypatch)

    assert session_manager.reap_orphan_support_processes() == 0
    assert [entry for entry in signals if entry[1] != 0] == []


def test_process_ppid_ignores_spaces_in_comm(tmp_path):
    session_manager, _ = manager(tmp_path)
    proc_dir = session_manager.proc_dir
    entry = proc_dir / "7000"
    entry.mkdir(parents=True)
    (entry / "stat").write_text('7000 (my ssh (weird)) S 42 0 0\n')

    assert SessionManager._process_ppid(proc_dir, 7000) == 42


def test_process_ppid_returns_none_for_unreadable_stat(tmp_path):
    session_manager, _ = manager(tmp_path)

    assert SessionManager._process_ppid(tmp_path, 7001) is None


def test_reap_is_a_noop_without_proc_and_without_processes(tmp_path, monkeypatch):
    session_manager, _ = manager(tmp_path)
    session_manager.proc_dir = tmp_path / "missing-proc"
    collect_signals(monkeypatch)

    assert session_manager.reap_orphan_support_processes() == 0

    session_manager.proc_dir.mkdir()
    assert session_manager.reap_orphan_support_processes() == 0
