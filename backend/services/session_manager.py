from __future__ import annotations

import errno
import logging
import os
import secrets
import signal
import socket
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Lock

from fastapi import HTTPException

from backend.event_log import record_event
from backend.schemas import SupportSessionResponse
from backend.security import token_digest
from backend.services import server_update

# Reuse Uvicorn's configured logger so INFO diagnostics reach journald too.
logger = logging.getLogger("uvicorn.error")
SERVICE_PORTS = {"web": 80, "v2raya": 2017, "nfqws2": 8090}


class SessionManager:
    def __init__(self, database, settings):
        self.database = database
        self.settings = settings
        self.processes: dict[int, subprocess.Popen] = {}
        self.lock = Lock()
        self.children: dict[int, set] = {}
        self.known_hosts = settings.support_private_key.parent / "router_known_hosts"
        # Linux exposes every process command line here; tests point it at a
        # directory with fake process entries.
        self.proc_dir = Path("/proc")

    @staticmethod
    def tunnel_is_listening(ssh_port: int) -> bool:
        """Check a localhost listener without opening a noisy SSH connection."""
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            probe.bind(("127.0.0.1", ssh_port))
            return False
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                return True
            logger.warning(
                "reverse tunnel probe failed port=%s error=%s", ssh_port, error
            )
            return False
        finally:
            probe.close()

    @staticmethod
    def _ssh_failure_detail(stderr: str) -> str:
        normalized = stderr.lower()
        if "host key verification failed" in normalized:
            return "SSH host key verification failed for the router tunnel"
        if "remote host identification has changed" in normalized:
            return "router SSH host key changed; wait for its next heartbeat and retry"
        if "permission denied" in normalized:
            return "router rejected the server support SSH key"
        if "connection refused" in normalized:
            return "router reverse SSH port refused the connection"
        if "connection timed out" in normalized or "operation timed out" in normalized:
            return "router reverse SSH port timed out"
        if "no route to host" in normalized:
            return "router reverse SSH port is unreachable"
        if "could not resolve hostname" in normalized:
            return "router SSH endpoint hostname could not be resolved"
        if "address already in use" in normalized:
            return "a local support forwarding port is already in use"
        summary = " ".join(stderr.strip().split())
        if summary:
            return f"support SSH failed: {summary[:300]}"
        return "support SSH process exited without an error message"

    @staticmethod
    def terminate_process(process: subprocess.Popen) -> None:
        if process.poll() is not None:
            return
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=2)
        except ProcessLookupError:
            pass
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=2)

    @staticmethod
    def _read_cmdline(proc_dir: Path, pid: int) -> str | None:
        """Return a process command line, or None when it cannot be verified."""
        try:
            raw = (proc_dir / str(pid) / "cmdline").read_bytes()
        except OSError:
            return None
        return raw.replace(b"\0", b" ").decode("utf-8", "replace").strip()

    @staticmethod
    def _process_ppid(proc_dir: Path, pid: int) -> int | None:
        """Return a process parent pid, or None when it cannot be determined."""
        try:
            stat = (proc_dir / str(pid) / "stat").read_text()
        except OSError:
            return None
        # The comm field may contain spaces and parentheses, so the reliable
        # anchor is the last closing bracket; what follows is state, ppid, ...
        _, _, tail = stat.rpartition(")")
        fields = tail.split()
        if len(fields) < 2:
            return None
        try:
            return int(fields[1])
        except ValueError:
            return None

    @staticmethod
    def _is_api_process(cmdline: str | None) -> bool:
        """Recognise a command line belonging to another running API instance."""
        if not cmdline:
            return False
        return "uvicorn" in cmdline or "backend.main" in cmdline

    @staticmethod
    def _pid_alive(pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    def _is_support_ssh_process(self, cmdline: str) -> bool:
        """Recognise ssh processes started by this API for router support.

        Only the backend passes the support key to ssh, and every support
        connection targets the router loopback address, so this combination is
        specific enough to never match an unrelated process.
        """
        parts = cmdline.split()
        if not parts or parts[0].rsplit("/", 1)[-1] != "ssh":
            return False
        return str(self.settings.support_private_key) in cmdline and (
            "root@127.0.0.1" in cmdline
        )

    def _orphan_support_pids(self) -> list[int]:
        """List support ssh processes that no longer belong to this API run."""
        try:
            entries = list(self.proc_dir.iterdir())
        except OSError as error:
            logger.warning(
                "cannot inspect %s for orphan support processes: %s",
                self.proc_dir, error,
            )
            return []
        current_pid = os.getpid()
        found = []
        for entry in entries:
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            if pid == current_pid:
                continue
            cmdline = self._read_cmdline(self.proc_dir, pid)
            if not cmdline or not self._is_support_ssh_process(cmdline):
                continue
            # Only a process that was reparented is an orphan. A support forward
            # still owned by a live API instance must survive, otherwise
            # starting a second instance would break the first one's tunnels.
            parent_pid = self._process_ppid(self.proc_dir, pid)
            if parent_pid is None:
                logger.warning(
                    "cannot determine the parent of pid=%s; leaving it alone", pid
                )
                continue
            if parent_pid == os.getpid():
                continue
            if self._is_api_process(self._read_cmdline(self.proc_dir, parent_pid)):
                logger.info(
                    "pid=%s belongs to a running API instance (parent=%s); "
                    "leaving it alone", pid, parent_pid,
                )
                continue
            found.append(pid)
        return found

    def reap_orphan_support_processes(self) -> int:
        """Terminate support ssh processes left behind by a previous API run.

        Support forwards and browser terminals are started in their own process
        session, so they survive an API restart and keep their local ports
        bound. Without this cleanup the next support session would fail with
        "address already in use".
        """
        pids = self._orphan_support_pids()
        if not pids:
            return 0
        for pid in pids:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                continue
            except PermissionError:
                logger.warning("no permission to terminate pid=%s", pid)
        deadline = time.monotonic() + 3
        survivors = list(pids)
        while survivors and time.monotonic() < deadline:
            survivors = [pid for pid in survivors if self._pid_alive(pid)]
            if survivors:
                time.sleep(0.1)
        for pid in survivors:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        for pid in pids:
            logger.info("terminated orphan support ssh process pid=%s", pid)
            record_event(
                self.database,
                "warning",
                "support_session",
                "terminated an orphan support ssh process left by a previous "
                f"API run; pid={pid}",
            )
        return len(pids)

    def mark_interrupted_sessions(self) -> None:
        now = datetime.now(UTC).replace(microsecond=0).isoformat()
        with self.database.connect() as connection:
            connection.execute(
                """UPDATE support_sessions SET status = 'failed', ended_at = ?
                   WHERE status = 'active'""",
                (now,),
            )

    def cleanup_expired(self) -> None:
        now = datetime.now(UTC).replace(microsecond=0)
        with self.database.connect() as connection:
            expired = connection.execute(
                """SELECT id FROM support_sessions
                   WHERE status = 'active' AND expires_at <= ?""",
                (now.isoformat(),),
            ).fetchall()
        for row in expired:
            self.stop(row["id"])
        for session_id, process in list(self.processes.items()):
            if process.poll() is not None:
                self.processes.pop(session_id, None)
                self._mark_stopped(session_id, "failed")
                self._stop_children(session_id)
                with self.database.connect() as connection:
                    row = connection.execute(
                        """SELECT r.uuid FROM support_sessions s
                           JOIN routers r ON r.id = s.router_id WHERE s.id = ?""",
                        (session_id,),
                    ).fetchone()
                record_event(
                    self.database,
                    "error",
                    "support_session",
                    f"support SSH process exited unexpectedly; session_id={session_id}, "
                    f"exit_code={process.returncode}",
                    row["uuid"] if row else None,
                )

    def _write_known_host(self, ssh_port: int, host_key: str) -> None:
        with self.lock:
            self._update_known_host(ssh_port, host_key)

    def _update_known_host(self, ssh_port: int, host_key: str) -> None:
        if not host_key:
            raise HTTPException(409, "router has not reported its SSH host key yet")
        self.known_hosts.parent.mkdir(parents=True, exist_ok=True)
        target = f"[127.0.0.1]:{ssh_port}"
        existing: list[str] = []
        if self.known_hosts.exists():
            existing = self.known_hosts.read_text(encoding="utf-8").splitlines()
        lines = [line for line in existing if not line.startswith(f"{target} ")]
        key_parts = host_key.split()
        lines.append(f"{target} {' '.join(key_parts[:2])}")
        temporary = self.known_hosts.with_suffix(".tmp")
        temporary.write_text("\n".join(lines) + "\n", encoding="utf-8")
        temporary.chmod(0o600)
        temporary.replace(self.known_hosts)

    def _urls(
        self,
        session_id: int,
        router_id: int,
        expires_at: datetime,
        token: str,
        available_services: set[str],
    ):
        domain = self.settings.public_base_domain
        base = f"https://{{service}}.{domain}/_router_support/auth#{token}"
        return SupportSessionResponse(
            id=session_id,
            status="active",
            expires_at=expires_at,
            web_url=base.format(service="web") if "web" in available_services else None,
            v2raya_url=(
                base.format(service="v2raya")
                if "v2raya" in available_services else None
            ),
            nfqws2_url=(
                base.format(service="nfqws2")
                if "nfqws2" in available_services else None
            ),
        )

    def _ssh_base_command(self, ssh_port: int, *, scp: bool = False) -> list[str]:
        return [
            "scp" if scp else "ssh", "-i", str(self.settings.support_private_key),
            "-o", "IdentitiesOnly=yes",
            "-o", f"UserKnownHostsFile={self.known_hosts}",
            "-o", "StrictHostKeyChecking=yes",
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=5",
            "-P" if scp else "-p", str(ssh_port),
        ]

    def _probe_router_services(self, ssh_port: int) -> set[str]:
        """Read listening TCP ports through SSH without requiring router tools."""
        command = [
            *self._ssh_base_command(ssh_port),
            "-T",
            "root@127.0.0.1",
            "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null",
        ]
        try:
            result = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise HTTPException(502, f"could not probe router web services: {error}") from error
        if result.returncode != 0:
            detail = self._ssh_failure_detail(result.stderr)
            raise HTTPException(502, f"could not probe router web services: {detail}")

        listening_ports: set[int] = set()
        for line in result.stdout.splitlines():
            fields = line.split()
            if len(fields) < 4 or fields[3] != "0A" or ":" not in fields[1]:
                continue
            try:
                listening_ports.add(int(fields[1].rsplit(":", 1)[1], 16))
            except ValueError:
                continue
        return {
            name for name, port in SERVICE_PORTS.items() if port in listening_ports
        }

    @staticmethod
    def _web_forward_responds(local_port: int) -> bool:
        """Confirm that an SSH forward reaches an HTTP-speaking service."""
        try:
            with socket.create_connection(("127.0.0.1", local_port), timeout=1) as probe:
                probe.settimeout(2)
                probe.sendall(b"GET / HTTP/1.0\r\nHost: router\r\nConnection: close\r\n\r\n")
                return bool(probe.recv(1))
        except OSError:
            return False

    def _router_for_access(self, router_uuid: str):
        with self.database.connect() as connection:
            router = connection.execute(
                """SELECT id, ssh_port, router_ssh_host_key, last_seen
                   FROM routers WHERE uuid = ?""",
                (router_uuid,),
            ).fetchone()
        if not router:
            raise HTTPException(404, "router not found")
        now = datetime.now(UTC)
        if datetime.fromisoformat(router["last_seen"]) < now - timedelta(
            seconds=self.settings.heartbeat_timeout_seconds
        ):
            raise HTTPException(409, "router is offline")
        if not self.tunnel_is_listening(router["ssh_port"]):
            logger.warning(
                "router access denied: heartbeat active but reverse tunnel missing "
                "router_uuid=%s router_id=%s reverse_port=%s",
                router_uuid,
                router["id"],
                router["ssh_port"],
            )
            raise HTTPException(
                409,
                f"router heartbeat is active, but reverse SSH tunnel is not listening "
                f"on 127.0.0.1:{router['ssh_port']}; check the OpenWrt router-support log",
            )
        self._write_known_host(router["ssh_port"], router["router_ssh_host_key"])
        return router

    def rename_router(self, router_uuid: str, hostname: str) -> None:
        router = self._router_for_access(router_uuid)
        from backend.services.maintenance import snapshot
        snapshot(self, router_uuid, "system", "Перед сменой имени", session=False)
        remote_command = (
            f"uci set system.@system[0].hostname='{hostname}'; "
            "uci commit system; /etc/init.d/system reload"
        )
        result = subprocess.run(
            [*self._ssh_base_command(router["ssh_port"]), "root@127.0.0.1", remote_command],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=12,
            check=False,
        )
        if result.returncode != 0:
            raise HTTPException(502, "failed to change router hostname")
        with self.database.connect() as connection:
            connection.execute(
                "UPDATE routers SET name = ? WHERE uuid = ?", (hostname, router_uuid)
            )

    def disconnect_router_agent(
        self, router_uuid: str, ssh_port: int, router_host_key: str
    ) -> bool:
        if not self.tunnel_is_listening(ssh_port):
            logger.info(
                "router agent disconnect skipped: tunnel absent router_uuid=%s reverse_port=%s",
                router_uuid,
                ssh_port,
            )
            return False
        try:
            self._write_known_host(ssh_port, router_host_key)
            result = subprocess.run(
                [
                    *self._ssh_base_command(ssh_port),
                    "root@127.0.0.1",
                    "nohup sh -c 'sleep 1; "
                    "if [ -x /usr/sbin/router-support-uninstall ]; then "
                    "/usr/sbin/router-support-uninstall --purge; "
                    "elif [ -x /etc/init.d/router-support ]; then "
                    "/etc/init.d/router-support stop; "
                    "/etc/init.d/router-support disable; fi' "
                    ">/dev/null 2>&1 &",
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                timeout=8,
                check=False,
            )
            if result.returncode != 0:
                logger.warning(
                    "router agent disconnect command failed router_uuid=%s "
                    "reverse_port=%s exit_code=%s stderr=%r",
                    router_uuid,
                    ssh_port,
                    result.returncode,
                    result.stderr[-1000:],
                )
                return False
            else:
                logger.info(
                    "router agent disconnect requested router_uuid=%s reverse_port=%s",
                    router_uuid,
                    ssh_port,
                )
                return True
        except (OSError, subprocess.TimeoutExpired, HTTPException) as error:
            logger.warning(
                "router agent disconnect failed router_uuid=%s reverse_port=%s error=%s",
                router_uuid,
                ssh_port,
                error,
            )
            return False

    def access_spec(self, router_uuid: str, *, scp: bool = False) -> tuple[int, list[str]]:
        router = self._router_for_access(router_uuid)
        with self.database.connect() as connection:
            session = connection.execute(
                """SELECT id FROM support_sessions
                   WHERE router_id = ? AND status = 'active' AND expires_at > ?
                   ORDER BY id DESC LIMIT 1""",
                (router["id"], datetime.now(UTC).isoformat()),
            ).fetchone()
        if not session:
            raise HTTPException(409, "an active support session is required")
        return session["id"], self._ssh_base_command(router["ssh_port"], scp=scp)

    def terminal_spec(self, router_uuid: str) -> tuple[int, list[str]]:
        session_id, command = self.access_spec(router_uuid)
        return session_id, [
            *command, "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3",
            "-tt", "root@127.0.0.1",
        ]

    def register_child(self, session_id: int, process) -> bool:
        # A session may have ended while the OS was starting SSH or SCP.
        with self.lock, self.database.connect() as connection:
            if not connection.execute(
                "SELECT 1 FROM support_sessions WHERE id=? AND status='active' AND expires_at>?",
                (session_id, datetime.now(UTC).isoformat()),
            ).fetchone():
                return False
            self.children.setdefault(session_id, set()).add(process)
            return True

    def unregister_child(self, session_id: int, process) -> None:
        with self.lock:
            processes = self.children.get(session_id)
            if processes:
                processes.discard(process)
                if not processes:
                    self.children.pop(session_id, None)

    def _stop_children(self, session_id: int) -> None:
        with self.lock:
            children = self.children.pop(session_id, set())
        for child in children:
            if child.returncode is None:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

    def start(self, router_uuid: str, *, actor=None) -> SupportSessionResponse:
        now = datetime.now(UTC).replace(microsecond=0)
        with self.database.connect() as connection:
            router = connection.execute(
                """SELECT id, ssh_port, router_ssh_host_key, last_seen
                   FROM routers WHERE uuid = ?""",
                (router_uuid,),
            ).fetchone()
            if not router:
                raise HTTPException(404, "router not found")
            last_seen = datetime.fromisoformat(router["last_seen"])
            if last_seen < now - timedelta(seconds=self.settings.heartbeat_timeout_seconds):
                logger.warning(
                    "support start rejected: router offline router_uuid=%s last_seen=%s",
                    router_uuid,
                    router["last_seen"],
                )
                raise HTTPException(409, "router is offline")
            if not self.tunnel_is_listening(router["ssh_port"]):
                logger.warning(
                    "support start rejected: heartbeat active but reverse tunnel missing "
                    "router_uuid=%s router_id=%s reverse_port=%s last_seen=%s",
                    router_uuid,
                    router["id"],
                    router["ssh_port"],
                    router["last_seen"],
                )
                raise HTTPException(
                    409,
                    f"router heartbeat is active, but reverse SSH tunnel is not listening "
                    f"on 127.0.0.1:{router['ssh_port']}; check the OpenWrt router-support log",
                )
            active = connection.execute(
                """SELECT id, router_id FROM support_sessions
                   WHERE status = 'active' LIMIT 1"""
            ).fetchone()
            if active:
                detail = (
                    "router already has an active support session"
                    if active["router_id"] == router["id"]
                    else "another router already has an active support session"
                )
                raise HTTPException(409, detail)
            router_id = router["id"]

        self._write_known_host(router["ssh_port"], router["router_ssh_host_key"])
        available_services = self._probe_router_services(router["ssh_port"])
        local_ports = {
            "web": 31000 + router_id * 10 + 1,
            "v2raya": 31000 + router_id * 10 + 2,
            "nfqws2": 31000 + router_id * 10 + 3,
        }
        if max(local_ports.values()) > 65535:
            raise HTTPException(503, "support port pool exhausted")

        with self.database.connect() as connection:
            # The slow service probe above runs outside this transaction, so the
            # active-session check and the insert must be serialised here. The
            # fixed TLS service hosts share one browser cookie, so allowing two
            # sessions could silently switch an existing tab to another router.
            connection.execute("BEGIN IMMEDIATE")
            if server_update.running():
                raise HTTPException(409, "Дождитесь обновления сервера")
            active = connection.execute(
                """SELECT id, router_id FROM support_sessions
                   WHERE status = 'active' LIMIT 1"""
            ).fetchone()
            if active:
                detail = (
                    "router already has an active support session"
                    if active["router_id"] == router_id
                    else "another router already has an active support session"
                )
                raise HTTPException(409, detail)
            if connection.execute("""SELECT 1 FROM releases_queue WHERE router_id=?
                                  AND status IN ('installing','verifying')""", (router_id,)).fetchone():
                raise HTTPException(409, "Выполняется обновление агента")
            for name, remote_port in SERVICE_PORTS.items():
                connection.execute(
                    """INSERT INTO services (router_id, name, local_port, enabled)
                       VALUES (?, ?, ?, ?)
                       ON CONFLICT(router_id, name) DO UPDATE SET
                           local_port = excluded.local_port,
                           enabled = excluded.enabled""",
                    (router_id, name, remote_port, int(name in available_services)),
                )
            token = secrets.token_urlsafe(32)
            expires_at = now + timedelta(seconds=self.settings.support_session_seconds)
            if actor and actor["expires"]:
                expires_at = min(expires_at, datetime.fromtimestamp(actor["expires"], UTC))
                if expires_at <= datetime.now(UTC):
                    raise HTTPException(403, "Временный доступ истёк")
            if actor and actor["name"] != "bootstrap" and not connection.execute(
                "SELECT 1 FROM accounts WHERE name=?", (actor["name"],)
            ).fetchone():
                raise HTTPException(403, "Доступ отозван")
            cursor = connection.execute(
                """INSERT INTO support_sessions
                   (router_id, started_at, expires_at, status, token_digest,
                    web_port, v2raya_port, nfqws2_port)
                   VALUES (?, ?, ?, 'active', ?, ?, ?, ?)""",
                (
                    router_id,
                    now.isoformat(),
                    expires_at.isoformat(),
                    token_digest(token, self.settings.device_token_pepper),
                    local_ports["web"],
                    local_ports["v2raya"],
                    local_ports["nfqws2"],
                ),
            )
            session_id = cursor.lastrowid
            if actor:
                connection.execute("INSERT INTO support_owners VALUES (?,?,?)",
                                   (session_id, actor["name"], actor["expires"]))

        logger.info(
            "support start requested router_uuid=%s router_id=%s session_id=%s "
            "reverse_port=%s available_services=%s",
            router_uuid,
            router_id,
            session_id,
            router["ssh_port"],
            sorted(available_services),
        )
        record_event(
            self.database,
            "info",
            "support_session",
            f"support start requested; session_id={session_id}, reverse_port={router['ssh_port']}",
            router_uuid,
        )

        command = [
            "ssh", "-N", "-T", "-i", str(self.settings.support_private_key),
            "-o", "IdentitiesOnly=yes",
            "-o", f"UserKnownHostsFile={self.known_hosts}",
            "-o", "StrictHostKeyChecking=yes",
            "-o", "BatchMode=yes",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "ServerAliveInterval=20",
            "-o", "ServerAliveCountMax=3",
            "-p", str(router["ssh_port"]),
            "root@127.0.0.1",
        ]
        forward_args: list[str] = []
        for name in ("web", "v2raya", "nfqws2"):
            if name in available_services:
                forward_args.extend([
                    "-L",
                    f"127.0.0.1:{local_ports[name]}:127.0.0.1:{SERVICE_PORTS[name]}",
                ])
        command[-1:-1] = forward_args
        ssh_errors = tempfile.TemporaryFile(mode="w+t", encoding="utf-8")
        try:
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=ssh_errors,
                start_new_session=True,
            )
        except OSError as error:
            ssh_errors.close()
            self._mark_stopped(session_id, "failed")
            logger.exception(
                "could not start support SSH process router_uuid=%s session_id=%s",
                router_uuid,
                session_id,
            )
            record_event(
                self.database,
                "error",
                "support_session",
                f"could not start SSH process; session_id={session_id}; error={error}",
                router_uuid,
            )
            raise HTTPException(
                502, f"could not start support SSH process: {error}"
            ) from error
        deadline = time.monotonic() + 5
        ready = False
        readiness_port = next(
            (local_ports[name] for name in ("web", "v2raya", "nfqws2")
             if name in available_services),
            None,
        )
        started_waiting = time.monotonic()
        while time.monotonic() < deadline and process.poll() is None:
            if readiness_port is None and time.monotonic() - started_waiting >= 0.75:
                ready = True
                break
            try:
                if readiness_port is None:
                    time.sleep(0.1)
                    continue
                with socket.create_connection(("127.0.0.1", readiness_port), timeout=0.2):
                    ready = True
                    break
            except OSError:
                time.sleep(0.1)
        if not ready:
            self.terminate_process(process)
            ssh_errors.flush()
            ssh_errors.seek(0)
            stderr = ssh_errors.read(8192)
            ssh_errors.close()
            self._mark_stopped(session_id, "failed")
            detail = self._ssh_failure_detail(stderr)
            logger.error(
                "support SSH startup failed router_uuid=%s router_id=%s session_id=%s "
                "reverse_port=%s exit_code=%s detail=%s stderr=%r",
                router_uuid,
                router_id,
                session_id,
                router["ssh_port"],
                process.returncode,
                detail,
                stderr[-2000:],
            )
            record_event(
                self.database,
                "error",
                "support_session",
                f"support SSH startup failed; session_id={session_id}; {detail}",
                router_uuid,
            )
            raise HTTPException(502, detail)

        # A LISTEN entry can be bound only to a LAN address while the support
        # forward targets loopback. Verify the complete path and hide links
        # that do not return any HTTP data instead of exposing dead buttons.
        available_services = {
            name for name in available_services
            if self._web_forward_responds(local_ports[name])
        }
        with self.database.connect() as connection:
            for name in SERVICE_PORTS:
                connection.execute(
                    "UPDATE services SET enabled = ? WHERE router_id = ? AND name = ?",
                    (int(name in available_services), router_id, name),
                )
        ssh_errors.close()
        # A second operator can stop the session during the HTTP probes.
        try:
            with self.lock:
                with self.database.connect() as connection:
                    updated = connection.execute(
                        """UPDATE support_sessions SET process_pid = ?
                           WHERE id = ? AND status = 'active' AND expires_at > ?""",
                        (process.pid, session_id, datetime.now(UTC).isoformat()),
                    )
                    if not updated.rowcount:
                        raise HTTPException(409, "support session ended during startup")
                self.processes[session_id] = process
        except Exception:
            self.terminate_process(process)
            self._mark_stopped(session_id, "failed")
            raise
        logger.info(
            "support SSH established router_uuid=%s router_id=%s session_id=%s "
            "pid=%s verified_services=%s",
            router_uuid,
            router_id,
            session_id,
            process.pid,
            sorted(available_services),
        )
        record_event(
            self.database,
            "info",
            "support_session",
            f"support SSH established; session_id={session_id}, pid={process.pid}, "
            f"services={','.join(sorted(available_services)) or 'ssh-only'}",
            router_uuid,
        )
        return self._urls(
            session_id, router_id, expires_at, token, available_services
        )

    def _mark_stopped(self, session_id: int, status: str = "stopped") -> None:
        now = datetime.now(UTC).replace(microsecond=0).isoformat()
        with self.database.connect() as connection:
            connection.execute(
                """UPDATE support_sessions SET status = ?, ended_at = ?
                   WHERE id = ? AND status = 'active'""",
                (status, now, session_id),
            )

    def stop(self, session_id: int) -> None:
        with self.database.connect() as connection:
            router = connection.execute(
                """SELECT r.uuid FROM support_sessions s
                   JOIN routers r ON r.id = s.router_id WHERE s.id = ?""",
                (session_id,),
            ).fetchone()
        self._mark_stopped(session_id)
        self._stop_children(session_id)
        process = self.processes.pop(session_id, None)
        if process:
            self.terminate_process(process)
        record_event(
            self.database,
            "info",
            "support_session",
            f"support session stopped; session_id={session_id}",
            router["uuid"] if router else None,
        )

