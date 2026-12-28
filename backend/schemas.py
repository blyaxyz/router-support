from __future__ import annotations

import re
from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, FiniteFloat, field_validator

from backend.services.releases import VERSION

MAC_PATTERN = re.compile(r"^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$")


def normalize_mac(value: str) -> str:
    value = value.strip()
    if not MAC_PATTERN.fullmatch(value):
        raise ValueError("invalid MAC address")
    return value.upper()


class Hardware(BaseModel):
    cpu: str = Field(default="", max_length=256)
    soc: str = Field(default="", max_length=256)
    arch: str = Field(default="", max_length=128)
    packages: str = Field(default="", max_length=128)
    logical: int = Field(default=0, ge=0, le=4096)


class RegisterRequest(BaseModel):
    hardware: Hardware | None = None
    uuid: UUID
    hostname: str = Field(min_length=1, max_length=128)
    model: str = Field(default="", max_length=256)
    firmware: str = Field(default="", max_length=128)
    ram_mb: int | None = Field(default=None, ge=1, le=65536)
    mac_address: str = ""
    public_key: str = Field(min_length=40, max_length=16384)
    agent_version: str = Field(default="", pattern=rf"^({VERSION})?$")
    agent_protocol: int = Field(default=0, ge=0, le=1000)

    @field_validator("public_key")
    @classmethod
    def validate_public_key(cls, value: str) -> str:
        value = value.strip()
        if "\n" in value or "\r" in value:
            raise ValueError("public key must be one line")
        if not value.startswith(("ssh-ed25519 ", "ssh-rsa ")):
            raise ValueError("only Ed25519 and RSA SSH keys are supported")
        return value

    @field_validator("mac_address")
    @classmethod
    def validate_mac_address(cls, value: str) -> str:
        return normalize_mac(value) if value else ""


class RegisterResponse(BaseModel):
    uuid: UUID
    device_token: str
    ssh_host: str
    ssh_host_key: str
    ssh_user: str
    ssh_server_port: int
    reverse_port: int
    heartbeat_interval: int = 30


ExtraMetric = Literal[
    "load1", "connections", "conntrack_pct", "wan_changes", "wan_errors", "wan_drops",
    "link_mbps", "weak_wifi", "wifi_retries", "dns_ok", "ssh_process_s",
    "busy_2g", "busy_5g", "noise_2g", "noise_5g",
]

MetricName = Literal[
    ExtraMetric, "ssh_attempts", "ssh_restarts",
    "cpu",
    "ram",
    "flash",
    "uptime",
    "temp",
    "rx",
    "tx",
    "ping",
    "loss",
    "jitter",
    "dns_ms",
    "second",
    "wifi",
    "v2raya",
    "nfqws2",
]


class TunnelReport(BaseModel):
    phase: Literal[
        "registration", "running", "waiting", "no_key", "no_hosts", "no_client", "stopped"
    ]
    reason: Literal[
        "none",
        "unknown",
        "forward",
        "host_key",
        "auth",
        "dns",
        "network",
        "refused",
        "timeout",
        "closed",
        "options",
        "unconfirmed",
    ]
    port: int = Field(ge=0, le=65535)
    attempts: int = Field(ge=0, le=2147483647)
    restarts: int = Field(ge=0, le=2147483647)


class HeartbeatRequest(BaseModel):
    telemetry: dict[ExtraMetric, FiniteFloat] | None = None
    hardware: Hardware | None = None
    quality: dict[Literal["probe", "dns_ms", "second", "jitter"], FiniteFloat] | None = None
    approved_reboot: int = Field(default=0, ge=0, le=10**15)
    guard_result: str = Field(default="", pattern=r"^(?:|[0-9]{1,18} (?:confirmed|rolledback))$")
    recovery_capable: bool = False
    tunnel_diag: TunnelReport | None = None
    metrics: dict[MetricName, FiniteFloat] | None = None
    owner_approved: bool = False
    uuid: UUID
    hostname: str | None = Field(default=None, min_length=1, max_length=128)
    model: str | None = Field(default=None, max_length=256)
    firmware: str | None = Field(default=None, max_length=128)
    ram_mb: int | None = Field(default=None, ge=1, le=65536)
    mac_address: str | None = None
    ssh_host_key: str | None = Field(default=None, min_length=40, max_length=16384)
    public_key: str | None = Field(default=None, min_length=40, max_length=16384)
    agent_version: str | None = Field(default=None, pattern=rf"^{VERSION}$")
    agent_protocol: int | None = Field(default=None, ge=0, le=1000)

    @field_validator("public_key")
    @classmethod
    def validate_public_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip()
        if "\n" in value or "\r" in value or not value.startswith(("ssh-ed25519 ", "ssh-rsa ")):
            raise ValueError("invalid device public key")
        return value

    @field_validator("mac_address")
    @classmethod
    def validate_mac_address(cls, value: str | None) -> str | None:
        return normalize_mac(value) if value else value


class HeartbeatResponse(BaseModel):
    lite_mode: bool = False
    agent_update: str = ""
    accepted: Literal[True] = True
    server_time: datetime
    support_public_key: str
    server_url: str
    ssh_host: str
    ssh_host_key: str
    ssh_server_port: int
    tunnel_connected: bool
    reconnect: bool = False
    run_reboot: int = 0


class SupportSessionResponse(BaseModel):
    backup_warning: str = ""
    id: int
    status: Literal["active", "stopped", "failed"]
    expires_at: datetime
    web_url: str | None
    v2raya_url: str | None
    nfqws2_url: str | None


class PendingConnectionResponse(BaseModel):
    id: int
    uuid: UUID
    status: Literal["pending", "revoked", "accepted", "rejected"]
    trusted: bool
    name: str
    model: str
    firmware: str
    mac_address: str
    public_ip: str
    agent_protocol: int
    first_seen: datetime
    last_seen: datetime
    attempt_count: int
    restorable: bool


class RouterResponse(BaseModel):
    ssh_last_success: int | None = None
    ssh_last_retry: int | None = None
    hardware: Hardware | None = None
    drops: int = 0
    last_backup: int | None = None
    health: dict | None = None
    tunnel_diag: TunnelReport | None = None
    agent_tag: str = ""
    agent_job: str | None = None
    job_version: str | None = None
    updates_configured: bool = False
    managed_updates: bool = False
    client_id: int | None = None
    consent: bool = False
    lite: bool = False
    approved: int = 0
    metrics: dict | None = None
    sample_at: int | None = None
    agent_version: str = ""
    agent_update: str = ""
    status_since: datetime | None = None
    uuid: UUID
    name: str
    model: str
    firmware: str
    ram_mb: int | None
    mac_address: str
    ssh_port: int
    status: Literal["online", "degraded", "offline"]
    tunnel_status: Literal["connected", "disconnected"]
    notes: str
    public_ip: str
    ip_country: str
    ip_region: str
    ip_city: str
    ip_isp: str
    ip_asn: str
    created_at: datetime
    last_seen: datetime


class RenameRouterRequest(BaseModel):
    hostname: str = Field(pattern=r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")


class RouterNotesRequest(BaseModel):
    notes: str = Field(default="", max_length=2000)


class TerminalTicketResponse(BaseModel):
    ticket: str
    expires_in: int = 30
