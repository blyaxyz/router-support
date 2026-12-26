#!/usr/bin/env bash
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
if [ -e /etc/router-support/migration-pause ] || grep -q '^ROUTER_SUPPORT_MIGRATION_RELAY=1$' "$ENV_FILE"; then
    echo "Managed transfer detected. Check routersupport-server migrate status." >&2
    exit 1
fi
temporary="$(mktemp /tmp/router-support-env.XXXXXX)"
trap 'rm -f "$temporary"' EXIT INT TERM
grep -v '^ROUTER_SUPPORT_MIGRATION_' "$ENV_FILE" >"$temporary"
install -o root -g root -m 0600 "$temporary" "$ENV_FILE"
if [ -f /opt/router-support/data/authorized_keys.pre-migration ]; then
    cp -a /opt/router-support/data/authorized_keys.pre-migration \
        /opt/router-support/data/authorized_keys
    chown router-tunnel:router-tunnel /opt/router-support/data/authorized_keys
    chmod 0600 /opt/router-support/data/authorized_keys
    rm -f /opt/router-support/data/authorized_keys.pre-migration
    systemctl reload ssh.service
fi
systemctl restart router-support.service
curl -fsS http://127.0.0.1:8000/healthz >/dev/null
echo "Migration announcements disabled. Routers already switched are not changed."
