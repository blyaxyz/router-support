#!/usr/bin/env bash
set -euo pipefail
install -m 0644 /opt/router-support/deploy/systemd/router-support-update{.socket,@.service} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now router-support-update.socket
