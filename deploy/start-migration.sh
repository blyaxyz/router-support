#!/usr/bin/env bash
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
if [ -e /etc/router-support/migration-pause ] || grep -q '^ROUTER_SUPPORT_MIGRATION_RELAY=1$' "$ENV_FILE"; then
    echo "Managed transfer detected. Check routersupport-server migrate status." >&2
    exit 1
fi
usage() {
    echo "usage: $0 --server-url https://new-panel --ssh-host host --ssh-port port [--ssh-host-key 'ssh-ed25519 ...'] [--allow-legacy]" >&2
    exit 2
}
SERVER_URL="" SSH_HOST="" SSH_PORT="" SSH_HOST_KEY="" ALLOW_LEGACY=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --server-url) SERVER_URL="${2:-}"; shift 2 ;;
        --ssh-host) SSH_HOST="${2:-}"; shift 2 ;;
        --ssh-port) SSH_PORT="${2:-}"; shift 2 ;;
        --ssh-host-key) SSH_HOST_KEY="${2:-}"; shift 2 ;;
        --allow-legacy) ALLOW_LEGACY=1; shift ;;
        *) usage ;;
    esac
done
case "$SERVER_URL" in https://*) SERVER_URL="${SERVER_URL%/}" ;; *) usage ;; esac
case "$SSH_HOST" in ''|*[!A-Za-z0-9:.-]*) usage ;; esac
case "$SSH_PORT" in ''|*[!0-9]*) usage ;; esac
[ "$SSH_PORT" -ge 1 ] && [ "$SSH_PORT" -le 65535 ] || usage
legacy_agents="$(python3 - <<'PY'
import sqlite3
c = sqlite3.connect('/opt/router-support/data/router-support.db')
print(c.execute('SELECT count(*) FROM routers WHERE agent_protocol < 2').fetchone()[0])
PY
)"
if [ "$legacy_agents" -gt 0 ] && [ "$ALLOW_LEGACY" -ne 1 ]; then
    echo "$legacy_agents router(s) have not confirmed migration-capable agent protocol 2." >&2
    echo "Run update-router-agents.sh while they are online, or use --allow-legacy" >&2
    echo "and keep the source server available for those devices." >&2
    exit 1
fi
curl -fsS --connect-timeout 8 --max-time 15 "$SERVER_URL/healthz" >/dev/null || {
    echo "Destination HTTPS health check failed; migration was not enabled" >&2
    exit 1
}
if [ -z "$SSH_HOST_KEY" ]; then
    SSH_HOST_KEY="$(ssh-keyscan -p "$SSH_PORT" -t ed25519 "$SSH_HOST" 2>/dev/null | awk 'NF >= 3 {print $2 " " $3; exit}')"
fi
case "$SSH_HOST_KEY" in ssh-ed25519\ *|ssh-rsa\ *) ;; *) echo "Could not verify destination SSH host key" >&2; exit 1 ;; esac

temporary="$(mktemp /tmp/router-support-env.XXXXXX)"
trap 'rm -f "$temporary"' EXIT INT TERM
grep -v '^ROUTER_SUPPORT_MIGRATION_' "$ENV_FILE" >"$temporary"
{
    printf 'ROUTER_SUPPORT_MIGRATION_SERVER_URL=%s\n' "$SERVER_URL"
    printf 'ROUTER_SUPPORT_MIGRATION_SSH_HOST=%s\n' "$SSH_HOST"
    printf 'ROUTER_SUPPORT_MIGRATION_SSH_PORT=%s\n' "$SSH_PORT"
    printf 'ROUTER_SUPPORT_MIGRATION_SSH_HOST_KEY="%s"\n' "$SSH_HOST_KEY"
} >>"$temporary"
install -o root -g root -m 0600 "$temporary" "$ENV_FILE"
systemctl restart router-support.service
curl -fsS http://127.0.0.1:8000/healthz >/dev/null
date -u +%Y-%m-%dT%H:%M:%SZ >/etc/router-support/migration-started-at
echo "Migration announcements enabled. Online routers will switch on their next heartbeat."
echo "Keep the source server running until every router has contacted the destination."
