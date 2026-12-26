#!/usr/bin/env bash
set -euo pipefail
if ! command -v age-keygen >/dev/null; then
    apt-get update
    apt-get install -y age
fi
install -m 0644 /opt/router-support/deploy/systemd/router-support-backup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now router-support-backup.timer
