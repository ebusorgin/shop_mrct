#!/bin/bash
# Только после запуска отдельной службы. В случае ошибки оставляем 503.
set -euo pipefail
site=/etc/nginx/sites-available/test-mix.conf
domain=test.mix.severomorets.com
test "$(readlink -f /etc/nginx/sites-enabled/test-mix.conf)" = "$site"
grep -Fq 'server_name test.mix.severomorets.com;' "$site"
curl -fsS --max-time 5 http://127.0.0.1:4100/api/health | grep -F '"environment":"pilot"'
maintenance() {
  sed 's|proxy_pass http://127.0.0.1:4100;|return 503;|' test-mix.conf > "$site"
  nginx -t && systemctl reload nginx
}
if [ "${1:-}" = --maintenance ]; then maintenance; exit; fi
if grep -Fq ':4000;' "$site"; then echo 'Сначала отключите прежний маршрут'; exit 1; fi
install -m 0644 test-mix.conf "$site"
trap maintenance ERR
nginx -t
systemctl reload nginx
sleep 1
curl -fsS --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/api/health" | grep -F '"environment":"pilot"'
