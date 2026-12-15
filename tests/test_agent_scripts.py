"""Shell helpers from the agent scripts that are easy to break silently."""
from __future__ import annotations

import subprocess
import shutil
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parents[1] / "openwrt-agent"


def run_shell(script: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["/bin/sh", "-c", script], capture_output=True, text=True, timeout=30
    )


def test_remove_matching_line_keeps_similarly_named_hosts(tmp_path: Path):
    """Uninstall must not delete known_hosts entries of other hosts.

    The pattern is a host name, and "oldsupport.example.com" contains
    "support.example.com", so a plain substring match silently removed an
    unrelated entry while cleaning up after this agent.
    """
    uninstall = (AGENT_DIR / "uninstall.sh").read_text()
    start = uninstall.index("remove_matching_line() {")
    end = uninstall.index("\n}", start) + len("\n}")
    helper = uninstall[start:end]

    hosts = tmp_path / "known_hosts"
    hosts.write_text(
        "support.example.com ssh-ed25519 AAAAOLD\n"
        "oldsupport.example.com ssh-ed25519 AAAAA\n"
        "[support.example.com]:2222 ssh-ed25519 BBBB\n"
        "other.test ssh-ed25519 CCCC\n"
    )
    script = (
        "set -eu\n"
        + helper
        + f'\nremove_matching_line "{hosts}" "support.example.com "\n'
        + f'remove_matching_line "{hosts}" "[support.example.com]:2222 "\n'
    )
    result = run_shell(script)

    assert result.returncode == 0, result.stderr
    remaining = hosts.read_text()
    assert "oldsupport.example.com" in remaining
    assert "other.test" in remaining
    assert "AAAAA" in remaining
    assert "CCCC" in remaining
    # Both of this agent's entries are gone.
    assert "AAAAOLD" not in remaining
    assert "BBBB" not in remaining


def test_agent_drops_only_its_own_known_host_entries(tmp_path: Path):
    """Refreshing the host key must not delete similarly named hosts.

    install_server_host_key() rewrites known_hosts on every heartbeat, so an
    unanchored match would keep removing "old<server>" entries forever.
    """
    agent = (AGENT_DIR / "files" / "router-support").read_text()
    start = agent.index("install_server_host_key() {")
    end = agent.index("\n}", start) + len("\n}")

    hosts = tmp_path / "known_hosts"
    hosts.write_text(
        "support.example.com ssh-ed25519 OLD\n"
        "oldsupport.example.com ssh-ed25519 KEEP\n"
        "[support.example.com]:2222 ssh-ed25519 OLD2\n"
        "keep.test ssh-ed25519 KEEP2\n"
    )
    script = (
        "set -eu\n"
        'log() { printf \'%s\\n\' "router-support: $*" >&2; }\n'
        f'KNOWN_HOSTS="{hosts}"\n'
        'SSH_HOST="support.example.com"\n'
        'SSH_SERVER_PORT="2222"\n'
        + agent[start:end]
        + "\ninstall_server_host_key 'ssh-ed25519 NEWKEY'\n"
    )
    result = run_shell(script)

    assert result.returncode == 0, result.stderr
    remaining = hosts.read_text()
    assert "oldsupport.example.com" in remaining
    assert "keep.test" in remaining
    # Exactly one entry for this server remains, carrying the new key. Counted
    # by line start: "oldsupport.example.com " contains the same substring.
    entries = [
        line
        for line in remaining.splitlines()
        if line.startswith("support.example.com ")
    ]
    assert entries == ["support.example.com ssh-ed25519 NEWKEY"]
    assert "OLD" not in remaining


def test_remove_matching_line_is_a_noop_for_a_missing_file(tmp_path: Path):
    uninstall = (AGENT_DIR / "uninstall.sh").read_text()
    start = uninstall.index("remove_matching_line() {")
    end = uninstall.index("\n}", start) + len("\n}")
    missing = tmp_path / "absent"

    result = run_shell(
        "set -eu\n" + uninstall[start:end] + f'\nremove_matching_line "{missing}" "x "\n'
    )

    assert result.returncode == 0, result.stderr
    assert not missing.exists()


def installer_http_helpers() -> str:
    installer = (AGENT_DIR / "install.sh").read_text()
    start = installer.index("http_client_candidates() {")
    end = installer.index("\nensure_http_post_client\n", start)
    return installer[start:end]


def http_probe_environment(tmp_path: Path, client_script: str) -> dict[str, str]:
    stubs = tmp_path / "stubs"
    stubs.mkdir()
    for tool in ("grep", "rm"):
        (stubs / tool).symlink_to(shutil.which(tool))
    client = stubs / "uclient-fetch"
    client.write_text(client_script)
    client.chmod(0o755)
    return {
        "PATH": str(stubs),
        "TMPDIR": str(tmp_path),
        "HOME": "/root",
    }


def test_installer_accepts_hidden_but_working_uclient_post_options(tmp_path: Path):
    env = http_probe_environment(
        tmp_path,
        """#!/bin/sh
case " $* " in
  *" --help "*) echo 'minimal help'; exit 0 ;;
esac
echo 'Connection refused' >&2
exit 4
""",
    )
    result = subprocess.run(
        [
            "/bin/sh",
            "-c",
            "set -eu\n" + installer_http_helpers() + "\nensure_http_post_client\n",
        ],
        capture_output=True,
        text=True,
        timeout=10,
        env=env,
    )

    assert result.returncode == 0, result.stderr
    assert "POST-capable HTTP clients: uclient-fetch" in result.stderr


def test_installer_rejects_uclient_without_post_options(tmp_path: Path):
    env = http_probe_environment(
        tmp_path,
        """#!/bin/sh
echo 'unrecognized option: --post-data' >&2
exit 2
""",
    )
    result = subprocess.run(
        [
            "/bin/sh",
            "-c",
            "set -eu\n" + installer_http_helpers() + "\nensure_http_post_client\n",
        ],
        capture_output=True,
        text=True,
        timeout=10,
        env=env,
    )

    assert result.returncode == 1
    assert "cannot send authenticated POST requests" in result.stderr
    assert "No POST-capable HTTP client found" in result.stderr
