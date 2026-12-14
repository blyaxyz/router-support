#!/usr/bin/env bash
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
AUTHORIZED_KEYS="/opt/router-support/data/authorized_keys"
grep -q '^ROUTER_SUPPORT_MIGRATION_SERVER_URL=' "$ENV_FILE" || {
    echo "Migration announcements are not enabled" >&2; exit 1;
}
echo "This disconnects all router tunnels from the source VPS." >&2
echo "The panel/API remains running so an offline router can still receive the new endpoint." >&2
if [ "${ROUTER_SUPPORT_MIGRATION_CONFIRM:-}" != "MIGRATE" ]; then
    printf 'Type MIGRATE to continue: ' >&2
    IFS= read -r confirmation </dev/tty
    [ "$confirmation" = "MIGRATE" ] || { echo "Cancelled"; exit 1; }
fi
if [ ! -f "$AUTHORIZED_KEYS.pre-migration" ]; then
    cp -a "$AUTHORIZED_KEYS" "$AUTHORIZED_KEYS.pre-migration"
fi
install -o router-tunnel -g router-tunnel -m 0600 /dev/null "$AUTHORIZED_KEYS"
while IFS= read -r sshd_pid; do
    kill "$sshd_pid" 2>/dev/null || true
done < <(pgrep -u router-tunnel -x sshd 2>/dev/null || true)
systemctl reload ssh.service
echo "Source reverse tunnels disconnected and new source logins blocked."
echo "Run migration-status.sh on the destination until every tunnel is online."
echo "Keep the source HTTPS API available during the chosen offline-router grace period."
