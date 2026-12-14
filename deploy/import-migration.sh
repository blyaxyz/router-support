#!/usr/bin/env bash
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
[ "$#" -eq 1 ] || { echo "usage: $0 migration-archive.tar.gz" >&2; exit 2; }
ARCHIVE="$1"
ENV_FILE="/etc/router-support/backend.env"
DATA_DIR="/opt/router-support/data"
[ -r "$ARCHIVE" ] || { echo "Migration archive is not readable" >&2; exit 1; }
[ -f "$ENV_FILE" ] && [ -d "$DATA_DIR" ] || {
    echo "Install Router Support on the destination server first" >&2
    exit 1
}

while IFS= read -r entry; do
    case "$entry" in
        router-support-migration|router-support-migration/*) ;;
        *) echo "Unsafe archive entry: $entry" >&2; exit 1 ;;
    esac
    case "/$entry/" in *'/../'*) echo "Unsafe archive path" >&2; exit 1 ;; esac
done < <(tar -tzf "$ARCHIVE")

WORK_DIR="$(mktemp -d /tmp/router-support-import.XXXXXX)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT INT TERM
tar -C "$WORK_DIR" -xzf "$ARCHIVE"
PAYLOAD="$WORK_DIR/router-support-migration"
(cd "$PAYLOAD" && sha256sum -c SHA256SUMS)
[ "$(sed -n 's/^format=//p' "$PAYLOAD/manifest")" = "1" ] || {
    echo "Unsupported migration archive format" >&2; exit 1;
}

read_secret() {
    sed -n "s/^$1=//p" "$PAYLOAD/backend.env" | tail -n 1 | tr -d '"'
}
BOOTSTRAP_TOKEN="$(read_secret ROUTER_SUPPORT_BOOTSTRAP_TOKEN)"
ENGINEER_TOKEN="$(read_secret ROUTER_SUPPORT_ENGINEER_TOKEN)"
TOKEN_PEPPER="$(read_secret ROUTER_SUPPORT_TOKEN_PEPPER)"
for value in "$BOOTSTRAP_TOKEN" "$ENGINEER_TOKEN" "$TOKEN_PEPPER"; do
    case "$value" in ''|*[!A-Za-z0-9._~-]*) echo "Invalid secret in archive" >&2; exit 1 ;; esac
done

ROLLBACK="$WORK_DIR/rollback"
mkdir -p "$ROLLBACK/data"
cp -a "$ENV_FILE" "$ROLLBACK/backend.env"
cp -a "$DATA_DIR/." "$ROLLBACK/data/"
rollback() {
    status="$?"
    trap - EXIT INT TERM
    if [ "$status" -ne 0 ]; then
        echo "Import failed; restoring destination state..." >&2
        cp -a "$ROLLBACK/backend.env" "$ENV_FILE"
        for name in router-support.db router-support.db-shm router-support.db-wal \
            authorized_keys support_key support_key.pub router_known_hosts; do
            rm -f "$DATA_DIR/$name"
        done
        cp -a "$ROLLBACK/data/." "$DATA_DIR/"
        chown -R router-tunnel:router-tunnel "$DATA_DIR"
        systemctl restart router-support.service || true
    fi
    cleanup
    exit "$status"
}
trap rollback EXIT INT TERM

systemctl stop router-support.service
rm -f "$DATA_DIR/router-support.db-shm" "$DATA_DIR/router-support.db-wal"
cp -a "$PAYLOAD/data/router-support.db" "$DATA_DIR/router-support.db"
for name in authorized_keys support_key support_key.pub router_known_hosts; do
    if [ -e "$PAYLOAD/data/$name" ]; then
        cp -a "$PAYLOAD/data/$name" "$DATA_DIR/$name"
    fi
done
replace_secret() {
    key="$1" value="$2"
    if grep -q "^${key}=" "$ENV_FILE"; then
        sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
    else
        printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
    fi
}
replace_secret ROUTER_SUPPORT_BOOTSTRAP_TOKEN "$BOOTSTRAP_TOKEN"
replace_secret ROUTER_SUPPORT_ENGINEER_TOKEN "$ENGINEER_TOKEN"
replace_secret ROUTER_SUPPORT_TOKEN_PEPPER "$TOKEN_PEPPER"
chmod 0600 "$ENV_FILE"
chown -R router-tunnel:router-tunnel "$DATA_DIR"
chmod 0600 "$DATA_DIR/support_key" "$DATA_DIR/router-support.db"
[ ! -e "$DATA_DIR/authorized_keys" ] || chmod 0600 "$DATA_DIR/authorized_keys"
systemctl start router-support.service
date -u +%Y-%m-%dT%H:%M:%SZ >/etc/router-support/migration-imported-at
for attempt in {1..20}; do
    curl -fsS http://127.0.0.1:8000/healthz >/dev/null && break
    [ "$attempt" -lt 20 ] || { echo "Destination health check failed" >&2; exit 1; }
    sleep 1
done
trap cleanup EXIT INT TERM
echo "Migration state imported successfully. Destination endpoint settings were preserved."
echo "Do not enable source-server migration until public HTTPS and SSH checks pass." >&2
