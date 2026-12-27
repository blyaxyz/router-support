#!/usr/bin/env bash
set -euo pipefail
umask 077
destination=/var/backups/router-support/scheduled
identity=/etc/router-support/backup.agekey
install -d -m 0700 "$destination"
work=$(mktemp -d "$destination/.work.XXXXXX")
trap 'rm -rf "$work"' EXIT
if [ ! -s "$identity" ]; then
    age-keygen -o "$work/key"
    install -m 0600 "$work/key" "$identity"
fi
recipient=$(age-keygen -y "$identity")
archive=$(bash /opt/router-support/deploy/export-migration.sh "$work")
name=$(basename "$archive").age
age -r "$recipient" -o "$work/sealed" "$archive"
age -d -i "$identity" "$work/sealed" | cmp - "$archive"
mv "$work/sealed" "$destination/$name"
find "$destination" -maxdepth 1 -type f -name 'router-support-migration-*.tar.gz.age' -mtime +13 -delete
echo "Verified backup: $destination/$name"
install -d -m 0755 /var/lib/router-support-backup
date +%s > /var/lib/router-support-backup/verified
chmod 0644 /var/lib/router-support-backup/verified
