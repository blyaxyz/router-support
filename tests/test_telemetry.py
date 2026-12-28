import json
import sqlite3
import subprocess
import time
from pathlib import Path

import pytest
from test_api import UUID
from test_workspace import ADMIN, BASE, site

from backend.schemas import HeartbeatRequest
from backend.services import telemetry
from backend.services.insights import connectivity


def test_history_roundtrip(site):
    client, state, _ = site
    start = int(time.time()) // 3600 * 3600 - 48 * 3600
    data = [
        (start + i * 30, json.dumps(dict(cpu=i % 61, rx=i, tx=6, uptime=i * 30,
                                        probe=i // 10 * 300, loss=10, second=1)))
        for i in range(145)
    ]
    with state.database.connect() as db:
        db.executemany("INSERT INTO samples VALUES(1,?,?)", data)
        before = connectivity(db, 1, start + 4500)
    url = BASE + "/metrics?hours=720&metric=cpu"
    original = client.get(url, headers=ADMIN).json()
    assert original
    telemetry.compact(state.database)
    telemetry.compact(state.database)
    with state.database.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM samples WHERE router_id=1").fetchone()[0] == 25
        packed = db.execute("SELECT length(payload) FROM sample_archive WHERE router_id=1").fetchone()[0]
        assert packed < sum(len(row[1]) for row in data[:120])
        restored = list(telemetry.history(db, 1, start + 60))
        assert [(row["stamp"], json.loads(row["data"])) for row in restored] == [
            (stamp, json.loads(raw)) for stamp, raw in data[2:]
        ]
        assert before == connectivity(db, 1, start + 4500)
        assert not list(telemetry.history(db, 2, start))
    assert client.get(url, headers=ADMIN).json() == original
    with state.database.connect() as db:
        db.execute("DELETE FROM routers WHERE id=1")
        assert not db.execute("SELECT 1 FROM sample_archive WHERE router_id=1").fetchone()


def test_probe_history_and_restart():
    def row(stamp, tick, probe):
        return dict(stamp=stamp, data=json.dumps(dict(uptime=tick, probe=probe, loss=33)))

    raw = [row(100, 100, 70), row(130, 130, 70), row(230, 70, 70), row(570, 410, 370)]
    assert [r["stamp"] for r in telemetry.probes(raw, 0)] == [70, 230, 530]
    assert [r["stamp"] for r in telemetry.probes(raw, 110)] == [230, 530]


def test_new_agent(site):
    client, _, device = site
    payload = {
        "uuid": UUID, "metrics": {"uptime": 550, "loss": 33},
        "quality": {"probe": 500, "second": 1},
        "telemetry": {"load1": 0.9, "noise_5g": -94, "dns_ok": 0, "ssh_process_s": 22},
        "tunnel_diag": dict(phase="running", reason="none", port=22001, attempts=8, restarts=3),
    }
    assert client.post("/api/routers/heartbeat", headers=device, json=payload).is_success
    r = client.get(BASE, headers=ADMIN).json()
    assert r["metrics"]["ssh_attempts"] == 8
    for key, value in payload["telemetry"].items():
        chart = client.get(BASE + "/metrics?metric=" + key, headers=ADMIN).json()
        assert chart[-1][key] == value
    last = client.get(BASE + "/connectivity", headers=ADMIN).json()["last"]
    assert last["stamp"] == r["sample_at"] - 50 and last["dns_ok"] == 0


def test_shell_full_telemetry(tmp_path):
    source = Path("openwrt-agent/files/router-support").read_text()
    helper = source[source.index("collect_metrics() {"):source.index("\nheartbeat() {")]
    for name, value in {
        "stat": "cpu  10 5 5 100 0 0 0 0", "uptime": "1200.00 400.00",
        "meminfo": "MemTotal: 65536 kB\nMemAvailable: 32768 kB", "loadavg": "0.12 0.23",
        "sys/net/netfilter/nf_conntrack_count": "40", "sys/net/netfilter/nf_conntrack_max": "100",
    }.items():
        file = tmp_path / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(value + "\n")
    for dev in ["eth0", "eth1"]:
        files = tmp_path / "class" / "net" / dev / "statistics"
        files.mkdir(parents=True)
        for key in ["rx_bytes", "tx_bytes", "rx_errors", "tx_errors", "rx_dropped", "tx_dropped"]:
            (files / key).write_text("1000\n")
    helper = helper.replace("/sys/class/", str(tmp_path) + "/class/").replace("/proc/", str(tmp_path) + "/")
    script = r"""
set -eu
ip(){ echo "default via 192.0.2.1 dev $devname"; }
df(){ :; }
ping(){ echo '3 packets transmitted, 2 packets received, 33% packet loss'; }
pidof(){ return 1; }
timeout(){ return 1; }
nslookup(){ :; }
iw(){
  case "$*" in
    dev) echo 'Interface wlan0';;
    *station*) printf 'Station example\n signal: -82 dBm\n tx retries: 22\n';;
    *survey*) printf 'frequency: 5220 MHz [in use]\nnoise: -90 dBm\nchannel active time: %s ms\nchannel busy time: %s ms\n' "$airtime" "$usedtime";;
  esac
}
""" + helper + r"""
LITE_MODE=false
devname=eth0 airtime=500 usedtime=400
collect_metrics
printf '{%s,"telemetry":{%s}}\n' "${METRICS#,}" "${EXTENDED#,}"
devname=eth1 airtime=600 usedtime=450
echo '1230.00 400.00' > uptime
collect_metrics
printf '{%s,"telemetry":{%s}}\n' "${METRICS#,}" "${EXTENDED#,}"
"""
    output = subprocess.check_output(["sh", "-c", script], text=True, cwd=tmp_path)
    first, second = [json.loads(line) for line in output.splitlines()]
    HeartbeatRequest(uuid=UUID, **second)
    m = second["telemetry"]
    assert first["metrics"]["wifi"] == 1
    assert "rx" not in second["metrics"]
    assert m["conntrack_pct"] == 40 and m["load1"] == 0.12
    assert m["weak_wifi"] == 1 and m["wifi_retries"] == 22
    assert m["wan_changes"] == 1 and m["wan_errors"] == 2000
    assert m["noise_5g"] == -90 and m["busy_5g"] == 50 and m["dns_ok"] == 0


def test_interrupted_compaction_rolls_back(site):
    _, state, _ = site
    start = int(time.time()) // 3600 * 3600 - 48 * 3600
    with state.database.connect() as db:
        db.executemany(
            "INSERT INTO samples VALUES(1,?,?)",
            [(start + i * 60, '{\n"cpu": 22\n}') for i in range(90)],
        )
        db.execute('''CREATE TRIGGER stop_compaction BEFORE DELETE ON samples
                      BEGIN SELECT RAISE(ABORT,'interrupted'); END''')
    with pytest.raises(sqlite3.IntegrityError, match="interrupted"):
        telemetry.compact(state.database)
    with state.database.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM samples WHERE router_id=1").fetchone()[0] == 90
        assert not db.execute("SELECT 1 FROM sample_archive").fetchone()
        db.execute("DROP TRIGGER stop_compaction")
    telemetry.compact(state.database)
    with state.database.connect() as db:
        assert len(list(telemetry.history(db, 1, start))) == 90
