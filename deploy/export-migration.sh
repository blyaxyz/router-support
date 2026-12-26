#!/usr/bin/env bash
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
DATA_DIR="/opt/router-support/data"
OUTPUT_DIR="${1:-/var/backups/router-support}"
[ -f "$ENV_FILE" ] && [ -f "$DATA_DIR/router-support.db" ] || {
    echo "Router Support installation was not found" >&2
    exit 1
}
install -d -o root -g root -m 0700 "$OUTPUT_DIR"
WORK_DIR="$(mktemp -d /tmp/router-support-migration.XXXXXX)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT INT TERM
PAYLOAD="$WORK_DIR/router-support-migration"
mkdir -p "$PAYLOAD/data"

# SQLite's online backup API produces a consistent database without stopping
# heartbeat processing on the source server.
python3 - "$DATA_DIR/router-support.db" "$PAYLOAD/data/router-support.db" <<'PY'
import sqlite3
import sys
source = sqlite3.connect(sys.argv[1])
target = sqlite3.connect(sys.argv[2])
with target:
    source.backup(target)
target.close()
source.close()
PY

cp -a "$ENV_FILE" "$PAYLOAD/backend.env"
for name in authorized_keys support_key support_key.pub router_known_hosts; do
    [ -e "$DATA_DIR/$name" ] && cp -a "$DATA_DIR/$name" "$PAYLOAD/data/$name"
done
cat >"$PAYLOAD/manifest" <<EOF
format=1
created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
source_domain=$(sed -n 's/^ROUTER_SUPPORT_PUBLIC_DOMAIN=//p' "$ENV_FILE")
EOF
(
    cd "$PAYLOAD"
    find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum >"$WORK_DIR/checksums"
    mv "$WORK_DIR/checksums" SHA256SUMS
)
ARCHIVE="$OUTPUT_DIR/router-support-migration-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
tar -C "$WORK_DIR" -czf "$ARCHIVE" router-support-migration
chmod 0600 "$ARCHIVE"
echo "$ARCHIVE"
echo "Migration archive contains credentials and private keys; transfer it securely." >&2
