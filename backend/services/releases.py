"""One shared GitHub release feed for the panel and OpenWrt heartbeats."""

import asyncio
import logging
import os
import re
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime

import httpx

from backend import __version__

REPOSITORY = "blyaxyz/router-support"
API = f"https://api.github.com/repos/{REPOSITORY}/releases"
VERSION = r"[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{1,6}"
TAG = re.compile(rf"(v|server-|openwrt-agent-)({VERSION})")
logger = logging.getLogger("uvicorn.error")


def number(version):
    if not version or not re.fullmatch(VERSION, version):
        return None
    return tuple(map(int, version.split(".")))


def supports_rollout(version):
    return (number(version) or ()) >= (2026, 12, 26, 2)


@dataclass(frozen=True)
class Release:
    version: str
    tag: str

    def newer_than(self, installed):
        current = number(installed)
        return current is not None and number(self.version) > current

    def public(self, component):
        # Both the bootstrap and its payload must come from the selected tag.
        root = f"https://raw.githubusercontent.com/{REPOSITORY}/refs/tags/{self.tag}"
        if component == "server":
            command = (
                f"curl -fsSL {root}/bootstrap-server.sh | "
                f"sudo env ROUTER_SUPPORT_REPO_REF={self.tag} ROUTER_SUPPORT_ACTION=update bash"
            )
        else:
            command = (
                f"wget -qO- {root}/bootstrap-openwrt.sh | "
                f"ROUTER_SUPPORT_RAW_ROOT={root} ROUTER_SUPPORT_ACTION=update sh"
            )
        if component == "agent" and os.getenv("ROUTER_SUPPORT_RELEASE_KEY"):
            command = None
        if component == "server" and os.getenv("ROUTER_SUPPORT_RELEASE_KEY"):
            command = f"sudo bash /opt/router-support/deploy/verified-server-update.sh {self.tag}"
        return {
            **asdict(self),
            "command": command,
            "url": f"https://github.com/{REPOSITORY}/releases/tag/{self.tag}",
        }


def select_releases(items, beta=False):
    if not isinstance(items, list):
        raise ValueError("Invalid release list")
    result = {}
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("tag_name"), str):
            raise ValueError("Invalid release entry")
        if item.get("draft") or (item.get("prerelease") and not beta):
            continue
        match = TAG.fullmatch(item["tag_name"])
        if not match:
            continue
        prefix, version = match.groups()
        release = Release(version, match[0])
        components = {
            "v": ("server", "agent"),
            "server-": ("server",),
            "openwrt-agent-": ("agent",),
        }[prefix]
        for component in components:
            if component not in result or release.newer_than(result[component].version):
                result[component] = release
    return result


async def fetch_releases():
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.get(
            API, params={"per_page": 100}, headers={"Accept": "application/vnd.github+json"}
        )
        response.raise_for_status()
        return select_releases(response.json(), os.getenv("ROUTER_SUPPORT_CHANNEL") == "beta")


class ReleaseChecker:
    def __init__(self, hours):
        self.hours = hours
        self.latest = {}
        self.checked = None
        self.error = None
        self.attempt = None
        self.lock = asyncio.Lock()
        self.changed = asyncio.Event()

    @property
    def agent(self):
        return self.latest.get("agent")

    def status(self):
        server = self.latest.get("server")
        return {
            "installed": __version__,
            "channel": "Beta" if os.getenv("ROUTER_SUPPORT_CHANNEL") == "beta" else "Stable",
            "server": server.public("server") if server else None,
            "server_update": bool(server and server.newer_than(__version__)),
            "agent": self.agent.public("agent") if self.agent else None,
            "checked_at": self.checked,
            "interval_hours": self.hours,
            "error": self.error,
        }

    async def check(self):
        async with self.lock:
            if self.attempt is not None and time.monotonic() - self.attempt < 300:
                return self.status()
            self.attempt = time.monotonic()
            try:
                self.latest = await asyncio.wait_for(fetch_releases(), timeout=20)
            except (httpx.HTTPError, ValueError, TimeoutError) as exc:
                logger.warning("GitHub release check failed: %s", exc)
                self.error = "Не удалось проверить GitHub Releases."
                if self.hours:
                    self.error += " Автоматический повтор через 15 минут."
            else:
                self.error = None
                self.checked = datetime.now(UTC)
            self.changed.set()
            return self.status()

    async def wait_for_next_check(self, delay):
        try:
            await asyncio.wait_for(self.changed.wait(), timeout=delay)
        except TimeoutError:
            pass

    async def run(self):
        await self.check()
        while self.hours:
            # Manual checks can change the next retry deadline.
            self.changed.clear()
            delay = 900 if self.error else self.hours * 3600
            await self.wait_for_next_check(delay)
            if not self.changed.is_set():
                await self.check()
