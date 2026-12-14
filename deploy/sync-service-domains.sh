#!/usr/bin/env bash
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run as root" >&2; exit 1; }
ENV_FILE="/etc/router-support/backend.env"
DOMAIN="$(sed -n 's/^ROUTER_SUPPORT_PUBLIC_DOMAIN=//p' "$ENV_FILE")"
TLS_IP="$(sed -n 's/^ROUTER_SUPPORT_TLS_IP=//p' "$ENV_FILE")"
TELEMT_INTEGRATION="$(sed -n 's/^ROUTER_SUPPORT_TELEMT_INTEGRATION=//p' "$ENV_FILE")"
[ -n "$DOMAIN" ] || { echo "Public domain is not configured" >&2; exit 1; }

CERT_ARGS=(
    -d "$DOMAIN"
    -d "web.${DOMAIN}"
    -d "v2raya.${DOMAIN}"
    -d "nfqws2.${DOMAIN}"
)

if [ "$TELEMT_INTEGRATION" = "1" ]; then
    certbot certonly --webroot --webroot-path /var/www/router-support-acme \
        --cert-name router-support-domain --expand \
        --non-interactive --agree-tos "${CERT_ARGS[@]}"
elif [ -n "$TLS_IP" ]; then
    /opt/router-support-certbot/bin/certbot certonly \
        --non-interactive --agree-tos --expand \
        --preferred-profile shortlived \
        --webroot --webroot-path /var/www/router-support-acme \
        --cert-name router-support-ip --ip-address "$TLS_IP" \
        "${CERT_ARGS[@]}"
else
    certbot --apache --cert-name "$DOMAIN" --expand \
        --non-interactive --agree-tos --redirect "${CERT_ARGS[@]}"
fi
apache2ctl configtest
systemctl reload apache2
if [ "$TELEMT_INTEGRATION" = "1" ]; then
    /opt/router-support/deploy/configure-telemt-route.sh
fi
echo "TLS domains synchronized for panel and router web services"

