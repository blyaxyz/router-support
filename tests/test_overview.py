import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path

from test_api import UUID
from test_workspace import ADMIN, site  # noqa: F401

from backend.api.desk import fleet_history


def test_hardware_heartbeat_and_legacy_agent(site):
    client, _, device = site
    hardware = dict(
        cpu="MIPS 1004Kc", soc="MediaTek MT7621", arch="mips", packages="mipsel_24kc", logical=4
    )
    for payload in [{"hardware": hardware}, {}]:
        result = client.post(
            "/api/routers/heartbeat", headers=device, json={"uuid": UUID, **payload}
        )
        assert result.status_code == 200, result.text
        rows = client.get("/api/routers", headers=ADMIN).json()
        for row in rows:
            assert row["hardware"] == (hardware if row["uuid"] == UUID else None)


def test_scoped_counts(site):
    _, state, _ = site
    now = 1800000000
    with state.database.connect() as db:
        db.execute("DELETE FROM availability")
        for scoped, hours, status in [
            (True, 25, "online"),
            (False, 15, "offline"),
            (True, 2, "degraded"),
        ]:
            db.execute(
                "INSERT INTO availability(router_id,observed_at,status) SELECT id,?,? FROM routers WHERE (uuid=?)=?",
                (datetime.fromtimestamp(now - 3600 * hours, UTC).isoformat(), status, UUID, scoped),
            )
        full = fleet_history(db, None, now)
        restricted = fleet_history(db, UUID, now)
        assert len(full) == 24 and full[0]["total"] == 1 and full[-1]["total"] == 2
        assert full[-1]["offline"] == 1 and full[-2]["degraded"] == 1 and full[-3]["online"] == 1
        assert all(x["total"] == 1 and x["offline"] == 0 for x in restricted)


def test_hardware_agent(tmp_path):
    source = Path("openwrt-agent/files/router-support").read_text()
    cpu = tmp_path / "cpu"
    release = tmp_path / "release"
    cpu.write_text('processor : 0\nmodel name : ARMv8 "test"\nprocessor : 1\nSerial : hidden\n')
    release.write_text("DISTRIB_ARCH='aarch64_cortex-a53'\n")
    shell = "uname(){ echo aarch64; }; ubus(){ :; }; jsonfilter(){ echo MT7981; };\n"
    for name in ["json_escape", "hardware_info"]:
        i = source.index(name + "() {")
        shell += source[i : source.index("\n}", i) + 2] + "\n"
    shell = shell.replace("/proc/cpuinfo", str(cpu)).replace("/etc/openwrt_release", str(release))

    def read():
        return json.loads(subprocess.check_output(["sh", "-ec", shell + "hardware_info"]))

    assert read() == dict(
        cpu='ARMv8 "test"', soc="MT7981", arch="aarch64", packages="aarch64_cortex-a53", logical=2
    )
    cpu.write_text("system type : MT7621\ncpu model : MIPS 1004Kc\n")
    assert read()["cpu"] == "MIPS 1004Kc"
    cpu.unlink()
    assert read()["logical"] == 0
