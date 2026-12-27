"""Simulate procd's two independent workers without real SSH or sockets."""

import json
import subprocess
from pathlib import Path

import pytest

AGENT = Path("openwrt-agent/files/router-support").read_text()
REPORT = AGENT[AGENT.index("TUNNEL_DIR=") : AGENT.index("\nheartbeat() {")]
TUNNEL = AGENT[AGENT.index("start_tunnel() {") : AGENT.index("run_heartbeat_loop() {")]


def shell(tmp_path, body):
    src = "set -eu\n" + REPORT + TUNNEL + body
    src = src.replace("/var/run/router-support", str(tmp_path)).replace(
        "/proc/uptime", str(tmp_path / "uptime")
    )
    (tmp_path / "uptime").write_text("123.0 111.0\n")
    return subprocess.run(
        ["sh", "-c", src], capture_output=True, check=True, text=True, timeout=8
    ).stdout


@pytest.mark.parametrize(
    "message,reason",
    [
        ("Remote TCP forward request failed (port 22444)", "forward"),
        ("Connection refused", "refused"),
        ("No auth methods could be used", "auth"),
        ("Host key mismatch", "host_key"),
        ("Bad address 'example'", "dns"),
        ("Network is unreachable", "network"),
        ("Connection timed out", "timeout"),
        ("CLIENT sensitive text", "none"),
    ],
)
def test_report_sends_only_codes(tmp_path, message, reason):
    (tmp_path / "error").write_text(message)
    result = shell(
        tmp_path,
        """
    SEND_METRICS=1
    tunnel_attempt=3 recoveries=1 TUNNEL_PID=18 REVERSE_PORT=22001 last_error=none
    write_tunnel_status running
    read_tunnel_status
    echo "$TUNNEL_REPORT"
    """,
    )
    assert json.loads("{" + result.strip()[1:] + "}")["tunnel_diag"] == dict(
        phase="running", attempts=3, restarts=1, reason=reason, port=22001
    )
    assert message not in result


def test_recovery_requires_three_negative_checks_for_same_process(tmp_path):
    shell(
        tmp_path,
        """
    TUNNEL_CONNECTED=false report_pid=12
    watch_tunnel; watch_tunnel
    TUNNEL_CONNECTED=true; watch_tunnel
    TUNNEL_CONNECTED=false; watch_tunnel; watch_tunnel
    report_pid=13; watch_tunnel; watch_tunnel
    test ! -f "$TUNNEL_DIR/retry"
    watch_tunnel
    test "$(cat "$TUNNEL_DIR/retry")" = 13
    """,
    )


def test_live_client_loses_reverse_port_and_reconnects(tmp_path):
    fake = tmp_path / "dbclient"
    fake.write_text("#!/bin/sh\nexec /bin/sleep 4\n")
    fake.chmod(0o755)
    result = shell(
        tmp_path,
        """
    PATH="$TUNNEL_DIR:$PATH"
    TUNNEL_PID='' KEY_FILE="$TUNNEL_DIR/uptime" KNOWN_HOSTS="$TUNNEL_DIR/uptime"
    DEVICE_TOKEN=test SSH_HOST=example.test SSH_USER=test SSH_SERVER_PORT=22 REVERSE_PORT=22001
    load_config() { :; }
    log() { :; }
    sleep() {
        if [ "$1" != 5 ]; then return 0; fi
        if [ "$tunnel_attempt" = 2 ]; then
            stop_tunnel
            cat "$TUNNEL_DIR/status"
            exit 0
        fi
        read_tunnel_status
        TUNNEL_CONNECTED=false
        watch_tunnel
    }
    run_tunnel
    """,
    )
    assert result.split()[:3] == ["running", "2", "1"]
    assert result.split()[4] == "unconfirmed"


def test_forward_failure_visible_when_previous_listener_disappears(tmp_path):
    result = shell(
        tmp_path,
        """
    tunnel_attempt=3 recoveries=0 TUNNEL_PID=18 REVERSE_PORT=22001 last_error=timeout
    write_tunnel_status running
    read_tunnel_status
    TUNNEL_CONNECTED=true
    watch_tunnel
    read_tunnel_status
    echo "$reason"
    echo "Remote TCP forward request failed" > "$TUNNEL_DIR/error"
    read_tunnel_status
    echo "$reason"
    """,
    )
    assert result.split() == ["none", "forward"]


def test_stale_worker_is_reported_without_requesting_restart(tmp_path):
    result = shell(
        tmp_path,
        """
    echo 'running 3 2 345 none 1 22001' > "$TUNNEL_DIR/status"
    read_tunnel_status
    TUNNEL_CONNECTED=false
    watch_tunnel; watch_tunnel; watch_tunnel
    test ! -f "$TUNNEL_DIR/retry"
    echo "$phase"
    """,
    )
    assert result.strip() == "stopped"


def test_manual_retry_and_cooldown(tmp_path):
    shell(
        tmp_path,
        """
    TUNNEL_CONNECTED=true RECONNECT=true report_pid=12
    watch_tunnel
    test "$(cat "$TUNNEL_DIR/retry")" = 12
    rm -f "$TUNNEL_DIR/retry"
    report_pid=23
    watch_tunnel
    test ! -f "$TUNNEL_DIR/retry"
    """,
    )
