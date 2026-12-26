#!/usr/bin/env bash
set -euo pipefail

[[ "$(id -u)" == 0 ]] || { echo "Run as root" >&2; exit 1; }
tag="${1:-}"
[[ $tag =~ ^(v|server-)[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}\.[0-9]{1,6}$ ]] || exit 2
root=/opt/router-support
key="$(sed -n 's/^ROUTER_SUPPORT_RELEASE_KEY=//p' /etc/router-support/backend.env)"
[ -n "$key" ] || { echo "Release key not configured" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
base="https://github.com/blyaxyz/router-support/releases/download/$tag"
archive=router-support-release.tar.gz
for name in "$archive" "$archive.sig"; do
    curl -fsSL --max-time 120 --max-filesize 52428800 "$base/$name" -o "$work/$name"
done
"$root/.venv/bin/python" "$root/scripts/release-signature.py" verify --public "$key" --tag "$tag" --file "$work/$archive"
bash "$root/deploy/scheduled-backup.sh"
tar -xzf "$work/$archive" -C "$work" --no-same-owner
bash "$work/deploy/update-server.sh"
