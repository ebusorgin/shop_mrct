#!/bin/bash
# Ubuntu 24.04, PostgreSQL 16. Запуск от root только на новом стенде.
set -euo pipefail
umask 077
test "$(id -u)" = 0
test ! -e /etc/postgresql/16/mixpilot
test ! -e /opt/mixpilot
! getent passwd mixpilot >/dev/null || exit 1
test -z "$(ss -H -ltn 'sport = :4100 or sport = :5544')"
useradd --system --create-home --home-dir /var/lib/mixpilot --shell /usr/sbin/nologin mixpilot
install -d -m 0750 -g mixpilot /opt/mixpilot /opt/mixpilot/releases
install -d -m 0700 /etc/mixpilot /var/backups/mixpilot
install -d -m 0700 -o mixpilot -g mixpilot /var/lib/mixpilot/uploads/waybills
chown mixpilot:mixpilot /var/lib/mixpilot/uploads
printf 'd /run/mixpilot-db 0750 postgres mixpilot -\n' > /etc/tmpfiles.d/mixpilot.conf
systemd-tmpfiles --create /etc/tmpfiles.d/mixpilot.conf
pg_createcluster 16 mixpilot --port=5544 --socketdir=/run/mixpilot-db \
  --locale=C.UTF-8 --start-conf=auto -- --auth-local=peer --auth-host=scram-sha-256
cat >>/etc/postgresql/16/mixpilot/postgresql.conf <<'EOF'
listen_addresses = ''
shared_buffers = '32MB'
max_connections = 30
EOF
cat >/etc/postgresql/16/mixpilot/pg_hba.conf <<'EOF'
local all postgres peer
local mixpilot_crm,mixpilot_sheets mixpilot peer
local all all reject
EOF
systemctl daemon-reload
systemctl start postgresql@16-mixpilot
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -h /run/mixpilot-db -p 5544 -d postgres <<'SQL'
create role mixpilot login nosuperuser nocreatedb nocreaterole noreplication;
create database mixpilot_crm owner mixpilot;
create database mixpilot_sheets owner mixpilot;
SQL
cat >/etc/mixpilot/runtime.env <<'EOF'
NODE_ENV=production
MIX_ENV=pilot
PGHOST=/run/mixpilot-db
PGPORT=5544
PGUSER=mixpilot
PGDATABASE=mixpilot_crm
PG_SHEETS_DATABASE=mixpilot_sheets
DB_POOL_MAX=5
TRUST_PROXY=1
IMPORT_QUEUE_ENABLED=false
DOCUMENT_SCHEDULER_ENABLED=false
SHEET_WATCHER_ENABLED=false
SHEET_SYNC_MINUTES=0
PUSH_ENABLED=false
EOF
for account in ADMIN OFFICE NORTH SOUTH; do
  printf 'PILOT_%s_PASSWORD=%s\n' "$account" "$(openssl rand -hex 14)"
done >/etc/mixpilot/initial.env
