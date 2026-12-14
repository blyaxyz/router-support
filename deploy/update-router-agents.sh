#!/usr/bin/env bash
set -u

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
DB_FILE="/opt/router-support/data/router-support.db"
KEY_FILE="/opt/router-support/data/support_key"
KNOWN_HOSTS="/opt/router-support/data/router_known_hosts"
[ -f "$ENV_FILE" ] && [ -f "$DB_FILE" ] && [ -f "$KEY_FILE" ] || {
    echo "Router Support installation was not found" >&2; exit 1;
}
HEARTBEAT_TIMEOUT="$(sed -n 's/^ROUTER_SUPPORT_HEARTBEAT_TIMEOUT=//p' "$ENV_FILE")"
HEARTBEAT_TIMEOUT="${HEARTBEAT_TIMEOUT:-90}"
RAW_URL="https://raw.githubusercontent.com/blyaxyz/router-support/main/bootstrap-openwrt.sh"

mapfile -t ROUTERS < <(python3 - "$DB_FILE" "$HEARTBEAT_TIMEOUT" <<'PY'
import sqlite3, sys
from datetime import datetime, timedelta, timezone
c = sqlite3.connect(sys.argv[1])
threshold = datetime.now(timezone.utc) - timedelta(seconds=int(sys.argv[2]))
for uuid, name, port, seen in c.execute(
    "SELECT uuid, name, ssh_port, last_seen FROM routers ORDER BY name"
):
    if datetime.fromisoformat(seen) >= threshold:
        print(f"{uuid}\t{port}\t{name}")
PY
)
[ "${#ROUTERS[@]}" -gt 0 ] || { echo "No online routers to update"; exit 0; }

failed=0
for row in "${ROUTERS[@]}"; do
    IFS=$'\t' read -r uuid port name <<<"$row"
    echo "Updating $name ($uuid) through reverse port $port..."
    timeout 120 ssh -i "$KEY_FILE" -o IdentitiesOnly=yes \
        -o "UserKnownHostsFile=$KNOWN_HOSTS" -o StrictHostKeyChecking=yes \
        -o BatchMode=yes -o ConnectTimeout=8 -p "$port" root@127.0.0.1 \
        "wget -qO- '$RAW_URL' | ROUTER_SUPPORT_ACTION=1 sh" || true
    connected=0
    for attempt in {1..20}; do
        if ss -H -lnt "sport = :$port" | grep -q .; then
            connected=1
            break
        fi
        sleep 2
    done
    if [ "$connected" -eq 1 ]; then
        echo "  connection restored"
    else
        echo "  WARNING: reverse tunnel has not returned yet" >&2
        failed=$((failed + 1))
    fi
done
echo "Agent update pass complete: ${#ROUTERS[@]} online router(s), $failed warning(s)."
exit "$failed"
