#!/usr/bin/env bash
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
MARKER="/etc/router-support/migration-imported-at"
DB_FILE="/opt/router-support/data/router-support.db"
[ -s "$MARKER" ] && [ -f "$DB_FILE" ] || {
    echo "No imported migration is being tracked on this server" >&2; exit 1;
}
SINCE="$(cat "$MARKER")"
python3 - "$DB_FILE" "$SINCE" <<'PY'
import errno
import socket
import sqlite3
import sys
from datetime import datetime

database, since_text = sys.argv[1:]
since = datetime.fromisoformat(since_text.replace("Z", "+00:00"))
connection = sqlite3.connect(database)
managed = connection.execute(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_devices'"
).fetchone() and connection.execute("SELECT 1 FROM migration_devices LIMIT 1").fetchone()
rows = connection.execute(
    "SELECT uuid, name, ssh_port, received_at FROM routers r "
    "JOIN migration_devices d ON d.router_id=r.id ORDER BY name"
    if managed else "SELECT uuid, name, ssh_port, last_seen FROM routers ORDER BY name"
).fetchall()
migrated = 0
tunneled = 0
print(f"Migration heartbeat checkpoint: {since_text}")
print("MOVED  TUNNEL  REVERSE PORT  ROUTER")
for uuid, name, port, last_seen in rows:
    moved = bool(last_seen) if managed else datetime.fromisoformat(last_seen) > since
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", port))
        tunnel = False
    except OSError as error:
        tunnel = error.errno == errno.EADDRINUSE
    finally:
        probe.close()
    migrated += int(moved)
    tunneled += int(tunnel)
    print(f"{'yes' if moved else 'no ':5}  {'yes' if tunnel else 'no ':6}  {port:12}  {name} ({uuid})")
print(f"\nHeartbeats received by destination: {migrated}/{len(rows)}")
print(f"Reverse tunnels on destination: {tunneled}/{len(rows)}")
if migrated != len(rows):
    raise SystemExit(1)
PY
