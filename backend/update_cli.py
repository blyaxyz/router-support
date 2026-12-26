"""Interactive server release check and signed update."""

import argparse
import asyncio
import os
import subprocess
import sys
from pathlib import Path

import httpx

from backend import __version__
from backend.services.releases import fetch_releases

CONFIG = Path("/etc/router-support/backend.env")
UPDATER = Path("/opt/router-support/deploy/verified-server-update.sh")


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["migrate"]:
        from backend.migration import main as migrate

        return migrate(argv[1:])
    parser = argparse.ArgumentParser(
        prog="routersupport-server",
        description="Обновление сервера Router Support",
        epilog="Переезд на новый VPS — routersupport-server migrate --help",
    )
    parser.add_argument(
        "action",
        choices=["check", "update", "version"],
        nargs="?",
        help="Без аргументов — проверить и запросить подтверждение",
    )
    action = parser.parse_args(argv).action
    if action == "version":
        print(__version__)
        return 0
    if os.geteuid():
        print("Запустите через sudo routersupport-server", file=sys.stderr)
        return 1
    try:
        # Read only the channel. The environment file is not a shell script.
        os.environ["ROUTER_SUPPORT_CHANNEL"] = "stable"
        for line in CONFIG.read_text().splitlines():
            if line.startswith("ROUTER_SUPPORT_CHANNEL="):
                os.environ["ROUTER_SUPPORT_CHANNEL"] = line.partition("=")[2].strip().strip("\"'")
        latest = asyncio.run(fetch_releases()).get("server")
    except (OSError, httpx.HTTPError, ValueError) as exc:
        print(f"Не удалось проверить обновления сервера ({type(exc).__name__}).", file=sys.stderr)
        return 1
    if latest is None:
        print("Релиз сервера не найден.", file=sys.stderr)
        return 1
    print(f"Сервер {__version__}. Последний релиз {latest.tag}.", flush=True)
    if not latest.newer_than(__version__):
        print("Обновление не требуется.")
        return 0
    if action == "check":
        return 0
    if action is None:
        print("Установить обновление и перезапустить сервер? [y/N] ", end="", flush=True)
        if sys.stdin.readline().strip().lower() not in ("y", "yes", "д", "да"):
            return 0
    return subprocess.call(["/bin/bash", str(UPDATER), latest.tag])


if __name__ == "__main__":
    sys.exit(main())
