"""The agent must pick its HTTP client by sending a request, not by reading help.

Vendor firmware advertises different capabilities than it actually has: busybox
wget hides --header/--post-data unless it was built with
FEATURE_WGET_LONG_OPTIONS, and uclient-fetch may be a wget symlink. A real stub
per client is the only way to keep that fallback honest.
"""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

AGENT = (
    Path(__file__).resolve().parents[1] / "openwrt-agent" / "files" / "router-support"
)
START = "# --- http client section (start) ---"
END = "# --- http client section (end) ---"

# A client whose help text looks fine but which refuses POST arguments, the way
# a wget symlink without long options behaves.
REFUSING_CLIENT = """#!/bin/sh
for argument in "$@"; do
    case "$argument" in
        --post-data*)
            printf 'unrecognized option: %s\\n' "$argument" >&2
            exit 2
            ;;
    esac
done
printf 'fake help\\n'
exit 0
"""

# A client that accepts POST arguments and answers with a plausible body. Only
# real requests are logged: the agent also runs "<client> --help" first.
WORKING_CLIENT = """#!/bin/sh
case " $* " in
    *" --help "*)
        printf 'Usage: fake-client\\n  --timeout=SEC  request timeout\\n'
        exit 0
        ;;
esac
printf '%s\\n' "$(basename "$0")" >> "$STUB_LOG"
printf '{"device_token":"stub-token"}'
"""


# A client that is invoked but fails, like curl on a router without ca-bundle.
FAILING_CLIENT = """#!/bin/sh
attempts_file="$STUB_LOG.curl"
attempts=$(cat "$attempts_file" 2>/dev/null || echo 0)
printf '%s' "$((attempts + 1))" > "$attempts_file"
printf 'curl: (7) Failed to connect\\n' >&2
exit 7
"""


VALID_BODY_NONZERO_CLIENT = """#!/bin/sh
case " $* " in
    *" --help "*) exit 0 ;;
esac
printf '{"device_token":"from-uclient"}'
exit 8
"""


def http_client_section() -> str:
    lines = AGENT.read_text().splitlines()
    return "\n".join(lines[lines.index(START) : lines.index(END) + 1])


# Tools the agent's client selection relies on; they are linked into the stub
# directory so a test never sees an HTTP client the developer happens to have.
REQUIRED_TOOLS = (
    "mktemp", "grep", "tail", "tr", "sed", "cat", "rm", "basename",
)


def isolate(tmp_path: Path) -> Path:
    stubs = tmp_path / "stubs"
    stubs.mkdir(exist_ok=True)
    for tool in REQUIRED_TOOLS:
        real = shutil.which(tool)
        if real and not (stubs / tool).exists():
            (stubs / tool).symlink_to(real)
    return stubs


def build(tmp_path: Path, clients: dict[str, str]) -> tuple[Path, Path]:
    stubs = isolate(tmp_path)
    for name, content in clients.items():
        script = stubs / name
        script.write_text(content)
        script.chmod(0o755)
    harness = tmp_path / "harness.sh"
    harness.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        'log() { printf \'%s\\n\' "router-support: $*" >&2; }\n'
        + http_client_section()
        + '\nhttp_post "$1" "$2" "$3"\n'
        + 'if [ "${4:-}" = twice ]; then http_post "$1" "$2" "$3"; fi\n'
    )
    harness.chmod(0o755)
    return harness, tmp_path / "stub.log"


def run(
    script: Path, stub_log: Path, stubs: Path, extra: str | None = None
) -> subprocess.CompletedProcess:
    arguments = [
        str(script), "https://router.test/api/register", "token", '{"uuid":"x"}'
    ]
    if extra:
        arguments.append(extra)
    return subprocess.run(
        arguments,
        capture_output=True,
        text=True,
        timeout=30,
        env={
            "PATH": str(stubs),
            "STUB_LOG": str(stub_log),
            "TMPDIR": str(stubs),
            "HOME": "/root",
        },
    )


def test_falls_back_when_uclient_fetch_lacks_post_options(tmp_path):
    """The reported failure: a wget-shaped uclient-fetch must not block us."""
    harness, stub_log = build(
        tmp_path, {"uclient-fetch": REFUSING_CLIENT, "wget": WORKING_CLIENT}
    )
    result = run(harness, stub_log, tmp_path / "stubs")
    assert result.returncode == 0, result.stderr
    assert "device_token" in result.stdout
    assert stub_log.read_text().split() == ["wget"]


def test_prefers_curl_over_wget(tmp_path):
    harness, stub_log = build(
        tmp_path, {"curl": WORKING_CLIENT, "wget": WORKING_CLIENT}
    )
    result = run(harness, stub_log, tmp_path / "stubs")
    assert result.returncode == 0, result.stderr
    assert stub_log.read_text().split() == ["curl"]


def test_remembered_client_skips_reprobing(tmp_path):
    """A client that already worked is tried first on the next request."""
    harness, stub_log = build(
        tmp_path, {"uclient-fetch": REFUSING_CLIENT, "wget": WORKING_CLIENT}
    )
    stubs = tmp_path / "stubs"
    result = run(harness, stub_log, stubs, extra="twice")
    assert result.returncode == 0, result.stderr
    # uclient-fetch is rejected once; the remembered wget handles request two.
    assert stub_log.read_text().split() == ["wget", "wget"]


def test_network_failure_is_not_replayed_through_another_client(tmp_path):
    """A failed POST may have reached the server and is not safe to repeat."""
    harness, stub_log = build(
        tmp_path, {"curl": FAILING_CLIENT, "wget": WORKING_CLIENT}
    )
    result = run(harness, stub_log, tmp_path / "stubs")

    assert result.returncode == 7
    assert (tmp_path / "stub.log.curl").read_text() == "1"
    assert not stub_log.exists()


def test_valid_body_with_nonzero_exit_is_returned_once(tmp_path):
    """Old uclient-fetch can report HTTP 201 as exit 8; never append a retry."""
    harness, stub_log = build(
        tmp_path,
        {"uclient-fetch": VALID_BODY_NONZERO_CLIENT, "wget": WORKING_CLIENT},
    )
    result = run(harness, stub_log, tmp_path / "stubs")

    assert result.returncode == 8
    assert result.stdout == '{"device_token":"from-uclient"}'
    assert not stub_log.exists()


def test_uclient_fetch_alone_is_enough(tmp_path):
    """OpenWrt often ships uclient-fetch and no curl; that must be enough."""
    harness, stub_log = build(tmp_path, {"uclient-fetch": WORKING_CLIENT})
    result = run(harness, stub_log, tmp_path / "stubs")
    assert result.returncode == 0, result.stderr
    assert "device_token" in result.stdout
    assert stub_log.read_text().split() == ["uclient-fetch"]


def test_reports_every_client_when_none_can_post(tmp_path):
    harness, stub_log = build(
        tmp_path, {"uclient-fetch": REFUSING_CLIENT, "wget": REFUSING_CLIENT}
    )
    result = run(harness, stub_log, tmp_path / "stubs")
    assert result.returncode == 127
    assert "no HTTP client could send the request" in result.stderr
    assert "uclient-fetch (exit 2)" in result.stderr
    assert "wget (exit 2)" in result.stderr
    assert stub_log.exists() is False


@pytest.mark.parametrize("client", ["curl", "uclient-fetch"])
def test_candidate_probe_only_lists_installed_clients(tmp_path, client):
    stubs = isolate(tmp_path)
    (stubs / client).write_text(WORKING_CLIENT)
    (stubs / client).chmod(0o755)
    harness, stub_log = build(tmp_path, {})
    probe = tmp_path / "probe.sh"
    probe.write_text(
        "#!/bin/sh\n"
        "set -eu\n"
        + http_client_section()
        + '\nhttp_client_candidates | tr "\\n" " "\nprintf "\\n"\n'
    )
    probe.chmod(0o755)
    result = subprocess.run(
        [str(probe)],
        capture_output=True,
        text=True,
        timeout=30,
        env={
            "PATH": str(stubs),
            "STUB_LOG": str(stub_log),
            "TMPDIR": str(tmp_path.parent),
            "HOME": "/root",
        },
    )
    assert client in result.stdout
