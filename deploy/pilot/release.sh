#!/bin/bash
# Из каталога с pilot.tgz и unit-файлами. Первичный запуск с --seed.
set -euo pipefail
test "$(id -u)" = 0
base=/opt/mixpilot
export PATH=/opt/node-v26.13.1-linux-x64/bin:$PATH
test "$(node -p 'process.versions.node.split(".")[0]')" = 26
build=$(sha256sum pilot.tgz | cut -c1-16)
target=$base/releases/$build
if tar tzf pilot.tgz | grep -E '(^|/)(\.env|credentials.json|invoices|labels|legacy-data.sql|oneoff|uploads|node_modules)(/|$)|\.(pdf|webp|map)$'; then exit 1; fi
test -f /etc/mixpilot/runtime.env
if [ "${1:-}" = --update ]; then
  # Только приложение работающего пилота. Не меняем systemd, прокси и настройки БД.
  test "$(systemctl show -p User --value mixpilot.service)" = mixpilot
  test "$(readlink -f "$base/current")" = "$base/releases/${2:?expected pilot build}"
  curl -fsS --max-time 10 http://127.0.0.1:4100/api/health | grep -F '"environment":"pilot"'
  runuser -u mixpilot -- psql -XqAt -h /run/mixpilot-db -p 5544 -d mixpilot_crm \
    -c "select current_database(), current_user" | grep -Fx 'mixpilot_crm|mixpilot'
else
  install -m 0644 mixpilot.socket mixpilot.service /etc/systemd/system/
  install -m 0700 backup.sh "$base/backup.sh"
  install -m 0644 mixpilot-backup.service mixpilot-backup.timer /etc/systemd/system/
  systemctl daemon-reload
fi
if [ ! -f "$target/build.env" ]; then
  install -d -m 0750 -g mixpilot "$target"
  tar -xzf pilot.tgz --no-same-owner --no-same-permissions -C "$target"
  test -f "$target/client/dist/crm/browser/index.html"
  test -f "$target/server/dist/sql/migrations/0003-receipt-lots.sql"
  deps=$base/deps-$(sha256sum "$target/server/package-lock.json" | cut -c1-16)
  if [ ! -f "$deps/.ready" ]; then
    install -d -o mixpilot -g mixpilot -m 0750 "$deps"
    cp "$target/server/"package*.json "$deps/"
    (cd "$deps" && runuser -u mixpilot -- npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
    chown -R root:mixpilot "$deps"
    touch "$deps/.ready"
  fi
  ln -sfn "$deps/node_modules" "$target/server/node_modules"
  ln -sfn /var/lib/mixpilot/uploads "$target/server/uploads"
  printf 'MIX_BUILD=%s\n' "$build" >"$target/build.env"
fi
ln -sfn dist/sql "$target/server/sql"
chmod -R go-w "$target"
if [ "${1:-}" = --seed ]; then
  (
    set -a
    source /etc/mixpilot/runtime.env
    if [ -f /etc/mixpilot/initial.env ]; then source /etc/mixpilot/initial.env; fi
    set +a
    cd "$target/server"
    runuser -u mixpilot -- node dist/seed.js
  )
fi
old=$(readlink "$base/current" || true)
activate() {
  ln -sfn "$1" "$base/next"
  mv -Tf "$base/next" "$base/current"
  systemctl restart mixpilot.service
}
if [ "${1:-}" != --update ]; then
  systemctl enable mixpilot.socket mixpilot.service
  systemctl enable --now mixpilot-backup.timer
fi
activate "$target"
if ! curl -fsS --max-time 15 http://127.0.0.1:4100/api/health | grep -F "\"build\":\"$build\""; then
  if [ -n "$old" ]; then activate "$old"; fi
  exit 1
fi
