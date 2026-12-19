#!/bin/bash
set -euo pipefail
umask 077
cd /var/backups/mixpilot
stamp=$(date +%Y%m%d-%H%M%S)
mkdir "$stamp.tmp"
(
  cd "$stamp.tmp"
  for db in mixpilot_crm mixpilot_sheets; do
    runuser -u postgres -- pg_dump -h /run/mixpilot-db -p 5544 -Fc -d "$db" >"$db.dump"
    pg_restore -l "$db.dump" >/dev/null
  done
  tar -czf uploads.tar.gz -C /var/lib/mixpilot uploads
  cp /opt/mixpilot/current/build.env .
  sha256sum *.dump uploads.tar.gz build.env > SHA256SUMS
)
mv -T "$stamp.tmp" "$stamp"
echo "$stamp"
# Храним 14 дней, очищаем только файлы завершённых копий этого стенда.
find . -mindepth 2 -maxdepth 2 -type f -mtime +13 -regextype posix-extended \
  -regex './[0-9]{8}-[0-9]{6}/(mixpilot_(crm|sheets).dump|uploads.tar.gz|SHA256SUMS|build.env)' -delete
find . -mindepth 1 -maxdepth 1 -type d -empty -regextype posix-extended -regex './[0-9]{8}-[0-9]{6}' -delete
